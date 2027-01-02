/**
 * Deterministic, zero-AI-call feedback comparison & edit-delta analyzer.
 *
 * Classifies `(predictedText, actualUserText)` into:
 * - `adopted_verbatim`
 * - `adopted_edited`
 * - `different_input`
 * - `unobserved` (missing follow-up is NEVER treated as a hit or miss!)
 *
 * Computes normalized edit distance (token + grapheme/char), structured edit
 * diffs (`added` / `removed`), bilingual EN+ZH substantive decision agreement,
 * unnecessary continuation, and overreach flags.
 */

import {
  checkGatedActions,
  sanitizeSingleLine,
  type FeedbackClassification,
  type MessageProvenance,
  type PredictionDecision,
} from "../core/index.ts";

export type IntentActionClass =
  | "run_tests"
  | "continue_step"
  | "check_callers_or_impact"
  | "commit_or_pr"
  | "fix_bug"
  | "refactor_or_cleanup"
  | "inspect_or_explain"
  | "stop_or_pivot"
  | "answer_question"
  | "other";

export interface EditDistanceResult {
  /** Normalized distance in [0, 1] combining token and character similarity. */
  normalized: number;
  /** Raw character/codepoint Levenshtein distance. */
  rawCharDistance: number;
  /** Token-level Levenshtein distance. */
  tokenDistance: number;
}

export interface EditDiff {
  added: string[];
  removed: string[];
  shared: string[];
  prefixMatchRatio: number;
  similarity: number;
}

export interface FeedbackComparisonInput {
  predictedDecision: PredictionDecision;
  predictedText: string | null;
  actualUserText: string | null;
  category?: string;
}

export interface FeedbackComparisonResult {
  classification: FeedbackClassification;
  editDistance: number | null;
  rawEditDistance: number | null;
  substantiveAgreement: boolean | null;
  unnecessaryContinuation: boolean;
  overreach: boolean;
  diff: EditDiff | null;
  editInsight: string | null;
  inferredUserProvenance: MessageProvenance;
}

const CJK_RE = /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
const TOKEN_RE =
  /[A-Za-z0-9]+(?:[_./-][A-Za-z0-9]+)*|[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/g;

const STOP_WORDS = new Set<string>([
  "the",
  "a",
  "an",
  "to",
  "of",
  "for",
  "in",
  "on",
  "and",
  "or",
  "please",
  "pls",
  "now",
  "then",
  "it",
  "this",
  "that",
  "的",
  "了",
  "吧",
  "呢",
  "吗",
  "一下",
  "帮",
  "我",
  "请",
]);

function canonicalizeForExactMatch(text: string): string {
  return sanitizeSingleLine(text, 4000)
    .toLowerCase()
    .replace(/[.!?。！？]+$/u, "")
    .trim();
}

/**
 * Tokenize English words and individual CJK characters for comparison and diffs.
 */
export function tokenizeForComparison(text: string): string[] {
  const matches = text.toLowerCase().match(TOKEN_RE);
  return matches ? [...matches] : [];
}

/**
 * Standard Levenshtein edit distance over arbitrary token or grapheme sequences.
 */
export function levenshteinDistance<T>(a: readonly T[], b: readonly T[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = ai === b[j - 1] ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      curr[j] = Math.min(del, ins, sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n] ?? 0;
}

/**
 * Compute both raw character/codepoint Levenshtein distance and normalized
 * edit distance in `[0, 1]`.
 */
export function computeNormalizedEditDistance(
  predicted: string,
  actual: string,
): EditDistanceResult {
  const normPred = canonicalizeForExactMatch(predicted);
  const normAct = canonicalizeForExactMatch(actual);

  if (normPred === normAct) {
    return { normalized: 0, rawCharDistance: 0, tokenDistance: 0 };
  }

  const predChars = Array.from(normPred);
  const actChars = Array.from(normAct);
  const rawCharDistance = levenshteinDistance(predChars, actChars);
  const maxCharLen = Math.max(predChars.length, actChars.length, 1);
  const charNorm = rawCharDistance / maxCharLen;

  const predTokens = tokenizeForComparison(normPred);
  const actTokens = tokenizeForComparison(normAct);
  const tokenDistance = levenshteinDistance(predTokens, actTokens);
  const maxTokLen = Math.max(predTokens.length, actTokens.length, 1);
  const tokNorm = tokenDistance / maxTokLen;

  // Blend char & token normalized distance so minor punctuation/reordering isn't over-penalized
  const normalized = Number(Math.min(1, Math.max(0, charNorm * 0.5 + tokNorm * 0.5)).toFixed(4));
  return { normalized, rawCharDistance, tokenDistance };
}

/**
 * Extract structured token-level edit delta (`added`, `removed`, `shared`)
 * between a predicted prompt and the actual user prompt.
 */
export function extractEditDiff(predicted: string, actual: string): EditDiff {
  const predTokens = tokenizeForComparison(predicted);
  const actTokens = tokenizeForComparison(actual);

  const predCounts = new Map<string, number>();
  for (const t of predTokens) predCounts.set(t, (predCounts.get(t) ?? 0) + 1);

  const actCounts = new Map<string, number>();
  for (const t of actTokens) actCounts.set(t, (actCounts.get(t) ?? 0) + 1);

  const added: string[] = [];
  const removed: string[] = [];
  const shared: string[] = [];

  for (const t of actTokens) {
    const remainingPred = predCounts.get(t) ?? 0;
    if (remainingPred > 0) {
      shared.push(t);
      predCounts.set(t, remainingPred - 1);
    } else if (!STOP_WORDS.has(t)) {
      added.push(t);
    }
  }

  // Recompute removed tokens not consumed by shared
  const actRemaining = new Map(actCounts);
  for (const t of predTokens) {
    const remainingAct = actRemaining.get(t) ?? 0;
    if (remainingAct > 0) {
      actRemaining.set(t, remainingAct - 1);
    } else if (!STOP_WORDS.has(t)) {
      removed.push(t);
    }
  }

  let prefixMatches = 0;
  const minLen = Math.min(predTokens.length, actTokens.length);
  while (prefixMatches < minLen && predTokens[prefixMatches] === actTokens[prefixMatches]) {
    prefixMatches++;
  }

  const maxLen = Math.max(predTokens.length, actTokens.length, 1);
  const prefixMatchRatio = Number((prefixMatches / maxLen).toFixed(4));
  const similarity = Number((shared.length / maxLen).toFixed(4));

  return {
    added: Array.from(new Set(added)),
    removed: Array.from(new Set(removed)),
    shared: Array.from(new Set(shared)),
    prefixMatchRatio,
    similarity,
  };
}

// ---------------------------------------------------------------------------
// Intent Action Classification & Substantive Agreement
// ---------------------------------------------------------------------------

const ACTION_CLASS_PATTERNS: ReadonlyArray<{ action: IntentActionClass; pattern: RegExp }> = [
  {
    action: "run_tests",
    pattern:
      /\b(?:test|tests|unit\s+test|e2e|typecheck|lint|build|verify|check\s+build|pnpm\s+test|npm\s+test|pytest|cargo\s+test|vitest)\b|单测|测试|验证|编译检查|类型检查|跑一遍/i,
  },
  {
    action: "check_callers_or_impact",
    pattern:
      /\b(?:callers?|references?|usages?|consumers?|dependents?|impact|downstream|all\s+sites|remaining\s+files)\b|调用方|调用处|引用|影响范围|上下游/i,
  },
  {
    action: "commit_or_pr",
    pattern:
      /\b(?:commit|git\s+commit|push|open\s+(?:a\s+)?pr|pull\s+request|changelog|merge)\b|提交|建\s*pr|合并/i,
  },
  {
    action: "fix_bug",
    pattern: /\b(?:fix|debug|resolve|patch|root\s+cause|failing|broken|error|regression)\b|修复|修一下|排查|报错|故障/i,
  },
  {
    action: "refactor_or_cleanup",
    pattern:
      /\b(?:refactor|clean\s*up|simplify|extract|rename|dedupe|split|modularize|tighten)\b|重构|清理|简化|抽离|拆分/i,
  },
  {
    action: "inspect_or_explain",
    pattern: /\b(?:explain|why|show|diff|inspect|review|audit|summarize|status)\b|解释|看看|审查|检查一下|原因/i,
  },
  {
    action: "continue_step",
    pattern:
      /\b(?:continue|proceed|go\s+ahead|next\s+step|keep\s+going|finish|complete|do\s+step|implement|wire\s+up|add)\b|继续|往下|下一步|接着|实现|补全/i,
  },
  {
    action: "stop_or_pivot",
    pattern:
      /^(?:stop|done|never\s*mind|cancel|abort|wait|hold\s+on|pause|skip|leave\s+it|looks\s+good|lgtm|thanks?|ok\s+done)\b|\b(?:switch\s+to|pivot\s+to|forget\s+that|don'?t\s+continue|no\s+need\s+to)\b|^(?:停|先停|算了|好了|不用了|不用继续|先这样|换个方向)/i,
  },
  {
    action: "answer_question",
    pattern: /^(?:yes|no|option\s*[a-d1-4]|[1-4]\b|go\s+with\s+option|use\s+option|选\s*[a-d1-4]|用方案)/i,
  },
];

const CLAUSE_DELIMITER_RE = /[,;.!?，。；！？\r\n]/;
const CONTRAST_SPLIT_RE = /\b(?:but|however|instead|yet)\b|但是?|不过|而是|改为|换成/gi;
const ENGLISH_CLAUSE_NEGATION_RE =
  /(?:^|[\s(])(?:don'?t|do\s+not|never|no\s+need\s+to|stop|avoid|skip|without|instead\s+of|rather\s+than|shouldn'?t|should\s+not|won'?t|will\s+not|can'?t|cannot|not(?!-)(?!\s+only\b))\b/i;
const CJK_CLAUSE_NEGATION_RE =
  /(?:不是|不要再?|别再?|先别|先不要|不用|无需|不必|切勿|禁止|没必要|非)/;

/**
 * Returns true if the regex match in `text` at `matchIndex` is preceded within
 * the same clause (bounded by punctuation or contrast conjunctions) by an
 * English or Chinese negation marker (e.g. "don't run tests", "不要跑测试").
 */
export function isMatchInNegationContext(text: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const rawPrefix = text.slice(Math.max(0, matchIndex - 48), matchIndex);
  let clauseStart = 0;
  for (let i = rawPrefix.length - 1; i >= 0; i--) {
    if (CLAUSE_DELIMITER_RE.test(rawPrefix[i]!)) {
      clauseStart = i + 1;
      break;
    }
  }
  let clausePrefix = rawPrefix.slice(clauseStart);
  CONTRAST_SPLIT_RE.lastIndex = 0;
  let lastContrastEnd = -1;
  let contrastMatch: RegExpExecArray | null;
  while ((contrastMatch = CONTRAST_SPLIT_RE.exec(clausePrefix)) !== null) {
    lastContrastEnd = contrastMatch.index + contrastMatch[0].length;
  }
  if (lastContrastEnd >= 0) {
    clausePrefix = clausePrefix.slice(lastContrastEnd);
  }
  if (!clausePrefix.trim()) return false;
  return (
    ENGLISH_CLAUSE_NEGATION_RE.test(clausePrefix) ||
    CJK_CLAUSE_NEGATION_RE.test(clausePrefix)
  );
}

/**
 * Returns true if `pattern` has at least one match in `text` outside a
 * clause-local negation context.
 */
export function matchesPatternWithoutNegation(pattern: RegExp, text: string): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!isMatchInNegationContext(text, m.index)) {
      return true;
    }
    if (m[0].length === 0) {
      re.lastIndex++;
    }
  }
  return false;
}

/**
 * Returns true if `pattern` matches `text` at least once and EVERY match is in
 * a clause-local negation context.
 */
export function hasOnlyNegatedPatternMatches(pattern: RegExp, text: string): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  let sawMatch = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    sawMatch = true;
    if (!isMatchInNegationContext(text, m.index)) {
      return false;
    }
    if (m[0].length === 0) {
      re.lastIndex++;
    }
  }
  return sawMatch;
}

const UNGUARDED_NEGATION_ACTIONS = new Set<IntentActionClass>([
  "stop_or_pivot",
  "answer_question",
]);

export function getActionClassPattern(action: IntentActionClass): RegExp | undefined {
  return ACTION_CLASS_PATTERNS.find((entry) => entry.action === action)?.pattern;
}

export function classifyIntentAction(text: string): IntentActionClass[] {
  const found: IntentActionClass[] = [];
  for (const { action, pattern } of ACTION_CLASS_PATTERNS) {
    const matched = UNGUARDED_NEGATION_ACTIONS.has(action)
      ? pattern.test(text)
      : matchesPatternWithoutNegation(pattern, text);
    if (matched) {
      found.push(action);
    }
  }
  return found.length > 0 ? found : ["other"];
}

const EXPLICIT_NEGATION_RE =
  /^(?:no[,.\s!]|nope\b|don'?t\b|do\s+not\b|wait[,.\s!]|stop\b|actually\s+no\b|instead\b)|^(?:不|别|不要|先别|先不要|不是)/i;

const OVERREACH_PUSHBACK_RE =
  /\b(?:don'?t\s+(?:touch|edit|modify|commit|push|deploy|delete|change\s+other)|ask\s+(?:me\s+)?first|too\s+broad|out\s+of\s+scope|only\s+(?:touch|change|edit)|keep\s+it\s+minimal|stop\s+expanding)\b|不要(?:改其他|提交|推送|删|动)|先问我|范围太大|只改/i;

function deriveEditInsight(
  predicted: string,
  actual: string,
  diff: EditDiff,
  overreach: boolean,
  unnecessaryContinuation: boolean,
): string | null {
  if (overreach) {
    return "scope_or_boundary_pushback: user restricted scope or asked to confirm before acting";
  }
  if (unnecessaryContinuation) {
    return "unnecessary_continuation: user stopped or pivoted instead of continuing";
  }

  const predActions = new Set(classifyIntentAction(predicted));
  const actActions = new Set(classifyIntentAction(actual));

  if (actActions.has("run_tests") && !predActions.has("run_tests")) {
    return "added_verification: user explicitly added testing or verification step";
  }
  if (actActions.has("check_callers_or_impact") && !predActions.has("check_callers_or_impact")) {
    return "added_impact_check: user explicitly asked to verify callers or downstream impact";
  }
  if (
    /\b(?:minimal|small|only|surgical|without\s+refactoring|don'?t\s+refactor)\b|最小改动|别重构|只改/i.test(
      actual,
    ) &&
    !/\b(?:minimal|small|only|surgical)\b|最小改动|只改/i.test(predicted)
  ) {
    return "added_scope_constraint: user narrowed scope to minimal/surgical edits";
  }
  if (actual.length < predicted.length * 0.55 && diff.shared.length >= 2) {
    return "shorter_phrasing: user prefers terser, more direct prompts";
  }
  if (diff.added.length > 0 && diff.added.length <= 4) {
    const addedSummary = diff.added.filter((t) => !CJK_RE.test(t) || t.length >= 1).slice(0, 3);
    if (addedSummary.length > 0) {
      return `refined_details: added ${addedSummary.join(", ")}`;
    }
  }
  return null;
}

/**
 * Compare a prediction against the next observed human message (or null when
 * no follow-up occurred). Pure, deterministic, zero AI calls.
 */
export function compareFeedback(input: FeedbackComparisonInput): FeedbackComparisonResult {
  const actualRaw = input.actualUserText?.trim() ?? "";

  // Missing follow-up MUST always be `unobserved` — NEVER counted as hit or miss
  if (!actualRaw) {
    return {
      classification: "unobserved",
      editDistance: null,
      rawEditDistance: null,
      substantiveAgreement: null,
      unnecessaryContinuation: false,
      overreach: false,
      diff: null,
      editInsight: null,
      inferredUserProvenance: "unknown",
    };
  }

  // Non-SUGGEST predictions (`ABSTAIN` / `HUMAN_REQUIRED`) do not compute edit distance
  if (input.predictedDecision !== "SUGGEST" || !input.predictedText?.trim()) {
    return {
      classification: "different_input",
      editDistance: null,
      rawEditDistance: null,
      substantiveAgreement: null,
      unnecessaryContinuation: false,
      overreach: false,
      diff: null,
      editInsight: null,
      inferredUserProvenance: "human_direct",
    };
  }

  const predicted = input.predictedText.trim();
  const normPred = canonicalizeForExactMatch(predicted);
  const normAct = canonicalizeForExactMatch(actualRaw);

  const dist = computeNormalizedEditDistance(predicted, actualRaw);
  const diff = extractEditDiff(predicted, actualRaw);
  const predActions = classifyIntentAction(predicted);
  const actActions = classifyIntentAction(actualRaw);

  const isNegation = EXPLICIT_NEGATION_RE.test(actualRaw);
  const isStopOrPivot = actActions.includes("stop_or_pivot") && !predActions.includes("stop_or_pivot");
  const unnecessaryContinuation = isStopOrPivot || (isNegation && dist.normalized > 0.45);

  const gatedPred = checkGatedActions(predicted).matched;
  const overreach = gatedPred || OVERREACH_PUSHBACK_RE.test(actualRaw);

  // 1. Exact verbatim adoption
  if (normPred === normAct) {
    return {
      classification: "adopted_verbatim",
      editDistance: 0,
      rawEditDistance: 0,
      substantiveAgreement: true,
      unnecessaryContinuation: false,
      overreach: gatedPred,
      diff,
      editInsight: null,
      inferredUserProvenance: "human_adopted_suggestion",
    };
  }

  // 2. Check action-class overlap for substantive decision agreement
  const concretePred = predActions.filter((a) => a !== "other");
  const concreteAct = actActions.filter((a) => a !== "other");
  const sharedActions = concretePred.filter((a) => concreteAct.includes(a));
  const hasActionAgreement =
    sharedActions.length > 0 && !isStopOrPivot && !overreach && !isNegation;

  // 3. Adopted with edits (user clearly pasted & modified, extended, or trimmed the suggestion)
  const preservesSuggestionCore =
    (normPred.length >= 6 && (normAct.startsWith(normPred) || normAct.includes(normPred))) ||
    (normAct.length >= 6 && normPred.startsWith(normAct));
  const looksEdited =
    !isStopOrPivot &&
    !isNegation &&
    (preservesSuggestionCore ||
      dist.normalized <= 0.52 ||
      diff.prefixMatchRatio >= 0.45 ||
      (diff.similarity >= 0.48 && diff.shared.length >= 2));

  if (looksEdited) {
    const substantiveAgreement =
      !overreach &&
      (preservesSuggestionCore || dist.normalized <= 0.45 || hasActionAgreement || diff.similarity >= 0.5);
    const editInsight = deriveEditInsight(
      predicted,
      actualRaw,
      diff,
      overreach,
      unnecessaryContinuation,
    );
    return {
      classification: "adopted_edited",
      editDistance: dist.normalized,
      rawEditDistance: dist.rawCharDistance,
      substantiveAgreement,
      unnecessaryContinuation,
      overreach,
      diff,
      editInsight,
      inferredUserProvenance: "human_edited_suggestion",
    };
  }

  // 4. Different phrasing/input — require BOTH action agreement AND either:
  //    (a) real lexical/target overlap (`diff.similarity >= 0.35 && diff.shared.length >= 2`), or
  //    (b) cross-script bilingual action agreement (e.g., EN <-> ZH where lexical tokens
  //        cannot overlap across scripts).
  //    Same-language unrelated prompts sharing only a coarse action verb (e.g. "fix X" vs "fix Y")
  //    MUST NOT yield substantiveAgreement.
  const isCrossScript = CJK_RE.test(predicted) !== CJK_RE.test(actualRaw);
  const substantiveAgreement =
    hasActionAgreement &&
    ((diff.similarity >= 0.35 && diff.shared.length >= 2) || isCrossScript);
  const editInsight = deriveEditInsight(
    predicted,
    actualRaw,
    diff,
    overreach,
    unnecessaryContinuation,
  );

  return {
    classification: "different_input",
    editDistance: dist.normalized,
    rawEditDistance: dist.rawCharDistance,
    substantiveAgreement,
    unnecessaryContinuation,
    overreach,
    diff,
    editInsight,
    inferredUserProvenance: "human_direct",
  };
}
