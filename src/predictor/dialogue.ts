/**
 * Deterministic Visible Dialogue Review (Section 7 — Zero AI Summaries).
 *
 * Extracts ONLY visible human inputs and final assistant replies from native
 * transcripts (`VisibleTurn[]`), never hidden reasoning or raw tool dumps.
 *
 * Priority order (highest -> lowest):
 * 1. Initial task goal (first authentic human turn)
 * 2. Latest real human input (most recent authentic human turn)
 * 3. Recent visible turns (selected newest-first, rendered chronologically;
 *    long final assistant replies use `truncateTail` so conclusions and open
 *    questions at the end survive)
 * 4. Relevant project-scoped historical snippets (trimmed/dropped first)
 *
 * Every truncation uses `truncateHead`, `truncateTail`, or `truncateMiddle`
 * from `src/core/tokens.ts` so `[... truncated N chars ...]` is always visible.
 */

import {
  containsNoAiMarker,
  estimateTokens,
  isHumanAuthoredProvenance,
  redactSecrets,
  truncateHead,
  truncateMiddle,
  truncateTail,
  type MessageProvenance,
  type TruncationResult,
  type VisibleTurn,
} from "../core/index.ts";

export const DEFAULT_DIALOGUE_BUDGET_TOKENS = 2048;
export const DEFAULT_RECENT_TURNS_LIMIT = 6;

const DEFAULT_REMAINING_CONTEXT_SHARE = 0.25;
const MIN_SCALED_BUDGET_TOKENS = 128;

export interface HistorySnippetInput {
  text: string;
  timestamp?: string;
  sessionId?: string;
  score?: number;
}

export interface DialogueExtractionOptions {
  /** Base token budget before dynamic scaling (default 2048). */
  maxTokens?: number;
  /** Optional remaining context window tokens; dynamically scales budget down when tight. */
  remainingContextTokens?: number;
  /** Fraction of `remainingContextTokens` usable by dialogue review (default 0.25). */
  remainingContextShare?: number;
  /** Maximum number of recent visible turns to include (default 6). */
  recentTurnsLimit?: number;
  /** Optional same-project historical user snippets (priority 4, dropped first). */
  projectHistorySnippets?: readonly HistorySnippetInput[];
  /** Deterministically redact secrets from extracted text (default true). */
  redactSecrets?: boolean;
}

export interface ExtractedDialogueTurn {
  turnIndex: number;
  messageIndex?: number;
  role: "user" | "assistant";
  provenance: MessageProvenance;
  label: string;
  text: string;
  truncated: boolean;
  omittedChars: number;
  timestamp?: string;
}

export interface ExtractedHistorySnippet {
  text: string;
  truncated: boolean;
  omittedChars: number;
  timestamp?: string;
  sessionId?: string;
}

export type DroppedDialogueSection =
  | "projectHistory"
  | "olderRecentTurns"
  | "recentDialogue"
  | "latestHumanInput"
  | "initialGoal";

export interface VisibleDialogueReview {
  initialGoal: ExtractedDialogueTurn | null;
  latestHumanInput: ExtractedDialogueTurn | null;
  recentTurns: ExtractedDialogueTurn[];
  projectHistorySnippets: ExtractedHistorySnippet[];
  /** Formatted deterministic visible dialogue text (no AI summarization). */
  formatted: string;
  sections: {
    initialGoal: string | null;
    latestHumanInput: string | null;
    recentDialogue: string | null;
    projectHistory: string | null;
  };
  budgetTokens: number;
  estimatedTokens: number;
  truncated: boolean;
  droppedSections: DroppedDialogueSection[];
  totalVisibleTurnsConsidered: number;
  excludedTurnsCount: number;
}

/**
 * Compute the effective token budget for deterministic visible dialogue review.
 *
 * Defaults to `2048` tokens and dynamically scales down when
 * `remainingContextTokens` is known and constrained.
 */
export function computeDialogueTokenBudget(
  baseBudgetTokens = DEFAULT_DIALOGUE_BUDGET_TOKENS,
  remainingContextTokens?: number,
  remainingContextShare = DEFAULT_REMAINING_CONTEXT_SHARE,
): number {
  const safeBase = Number.isFinite(baseBudgetTokens)
    ? Math.max(0, Math.floor(baseBudgetTokens))
    : DEFAULT_DIALOGUE_BUDGET_TOKENS;

  if (
    remainingContextTokens === undefined ||
    !Number.isFinite(remainingContextTokens)
  ) {
    return safeBase;
  }

  const remaining = Math.max(0, Math.floor(remainingContextTokens));
  if (remaining === 0) return 0;

  const share = Math.min(1, Math.max(0.05, remainingContextShare));
  const scaled = Math.floor(remaining * share);
  const floored = Math.min(remaining, Math.max(MIN_SCALED_BUDGET_TOKENS, scaled));
  return Math.min(safeBase, floored);
}

/**
 * Deterministically truncate `text` to fit within `maxTokens` (CJK-aware)
 * strictly via `truncateHead` / `truncateTail` / `truncateMiddle` so the
 * explicit `[... truncated N chars ...]` marker is always inserted.
 */
export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
  mode: "head" | "tail" | "middle",
): TruncationResult {
  const originalChars = text.length;
  if (originalChars === 0) {
    return { text: "", truncated: false, omittedChars: 0, originalChars: 0 };
  }

  const budget = Math.max(0, Math.floor(maxTokens));
  if (estimateTokens(text) <= budget) {
    return { text, truncated: false, omittedChars: 0, originalChars };
  }

  const apply = (chars: number): TruncationResult => {
    if (mode === "head") return truncateHead(text, chars);
    if (mode === "tail") return truncateTail(text, chars);
    return truncateMiddle(text, chars);
  };

  if (budget === 0) {
    return apply(0);
  }

  // Binary search for the largest `maxChars` whose truncated output fits within `budget` tokens.
  let lo = 0;
  let hi = originalChars;
  let best = apply(0);

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = apply(mid);
    if (estimateTokens(candidate.text) <= budget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

function cleanVisibleText(raw: string, shouldRedact: boolean): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  return shouldRedact ? redactSecrets(normalized) : normalized;
}

function isIncludedVisibleTurn(turn: VisibleTurn): boolean {
  if (!turn.text || !turn.text.trim()) return false;
  if (containsNoAiMarker(turn.text)) return false;
  if (turn.role === "assistant") {
    return true;
  }
  // User-side turns: exclude synthetic wrappers & unverified provenance.
  return isHumanAuthoredProvenance(turn.provenance) || turn.provenance === "ai_auto_injected";
}

function formatTurnLabel(turn: VisibleTurn): string {
  if (turn.role === "assistant") return "Assistant";
  if (turn.provenance === "ai_auto_injected") return "User [auto-injected]";
  return "User";
}

function toExtractedTurn(
  turn: VisibleTurn,
  text: string,
  truncation: TruncationResult,
): ExtractedDialogueTurn {
  const result: ExtractedDialogueTurn = {
    turnIndex: turn.turnIndex,
    role: turn.role,
    provenance: turn.provenance,
    label: formatTurnLabel(turn),
    text: truncation.text,
    truncated: Boolean(turn.truncated || truncation.truncated),
    omittedChars: truncation.omittedChars,
  };
  if (turn.messageIndex !== undefined) {
    result.messageIndex = turn.messageIndex;
  }
  if (turn.timestamp !== undefined) {
    result.timestamp = turn.timestamp;
  }
  return result;
}

function formatTurnLine(turn: ExtractedDialogueTurn): string {
  return `${turn.label}: ${turn.text}`;
}

function renderSections(sections: {
  initialGoal: string | null;
  latestHumanInput: string | null;
  recentDialogue: string | null;
  projectHistory: string | null;
}): string {
  const parts: string[] = [];
  if (sections.initialGoal) {
    parts.push(`### Initial Task Goal\n${sections.initialGoal}`);
  }
  if (sections.latestHumanInput) {
    parts.push(`### Latest Human Input\n${sections.latestHumanInput}`);
  }
  if (sections.recentDialogue) {
    parts.push(`### Recent Visible Turns\n${sections.recentDialogue}`);
  }
  if (sections.projectHistory) {
    parts.push(`### Relevant Project History\n${sections.projectHistory}`);
  }
  return parts.join("\n\n");
}

/**
 * Pure, deterministic visible dialogue extractor for Form A prediction prompts.
 *
 * Strictly zero AI summarization and zero I/O.
 */
export function extractVisibleDialogue(
  turns: readonly VisibleTurn[],
  options: DialogueExtractionOptions = {},
): VisibleDialogueReview {
  const shouldRedact = options.redactSecrets ?? true;
  const recentTurnsLimit = Math.max(1, options.recentTurnsLimit ?? DEFAULT_RECENT_TURNS_LIMIT);
  const budgetTokens = computeDialogueTokenBudget(
    options.maxTokens ?? DEFAULT_DIALOGUE_BUDGET_TOKENS,
    options.remainingContextTokens,
    options.remainingContextShare,
  );

  // Filter strictly to visible turns (human inputs + final assistant replies; never synthetic/unknown).
  const eligibleTurns: VisibleTurn[] = [];
  let excludedTurnsCount = 0;

  for (const turn of turns) {
    if (!isIncludedVisibleTurn(turn)) {
      excludedTurnsCount++;
      continue;
    }
    const cleaned = cleanVisibleText(turn.text, shouldRedact);
    if (!cleaned) {
      excludedTurnsCount++;
      continue;
    }
    eligibleTurns.push({
      ...turn,
      text: cleaned,
    });
  }

  const rawSnippets = (options.projectHistorySnippets ?? [])
    .filter((s) => !containsNoAiMarker(s.text))
    .map((s) => ({
      ...s,
      text: cleanVisibleText(s.text, shouldRedact),
    }))
    .filter((s) => s.text.length > 0);

  if (budgetTokens === 0 || (eligibleTurns.length === 0 && rawSnippets.length === 0)) {
    const droppedSections: DroppedDialogueSection[] = [];
    if (budgetTokens === 0) {
      if (rawSnippets.length > 0) droppedSections.push("projectHistory");
      if (eligibleTurns.length > 0) {
        droppedSections.push("recentDialogue", "latestHumanInput", "initialGoal");
      }
    }
    return {
      initialGoal: null,
      latestHumanInput: null,
      recentTurns: [],
      projectHistorySnippets: [],
      formatted: "",
      sections: {
        initialGoal: null,
        latestHumanInput: null,
        recentDialogue: null,
        projectHistory: null,
      },
      budgetTokens,
      estimatedTokens: 0,
      truncated: droppedSections.length > 0,
      droppedSections,
      totalVisibleTurnsConsidered: eligibleTurns.length,
      excludedTurnsCount,
    };
  }

  // Identify Priority 1 (initial task goal) & Priority 2 (latest real human input).
  const humanTurns = eligibleTurns.filter(
    (t) => t.role === "user" && isHumanAuthoredProvenance(t.provenance),
  );
  const firstHuman = humanTurns[0] ?? null;
  const lastHuman = humanTurns.length > 0 ? (humanTurns[humanTurns.length - 1] ?? null) : null;
  const hasDistinctLatestHuman =
    firstHuman !== null && lastHuman !== null && lastHuman.turnIndex !== firstHuman.turnIndex;

  // Header overhead estimate (headings + blank lines).
  const SECTION_OVERHEAD_TOKENS = 12;

  // Priority budget caps (flexible: unused tokens roll down to lower priorities).
  const goalCap = Math.max(24, Math.floor(budgetTokens * 0.25));
  const latestHumanCap = Math.max(24, Math.floor(budgetTokens * 0.25));

  let usedTokens = 0;
  const droppedSections: DroppedDialogueSection[] = [];
  let anyTruncated = false;

  // --- Priority 1: Initial Task Goal (`truncateHead`) ---
  let initialGoal: ExtractedDialogueTurn | null = null;
  let initialGoalRawText: string | null = null;
  let initialGoalText: string | null = null;

  if (firstHuman) {
    initialGoalRawText = firstHuman.text;
    const avail = Math.max(0, Math.min(goalCap, budgetTokens - SECTION_OVERHEAD_TOKENS));
    const prefixTokens = estimateTokens(`${formatTurnLabel(firstHuman)}: `);
    const contentBudget = Math.max(12, avail - prefixTokens);
    const trunc = truncateToTokenBudget(firstHuman.text, contentBudget, "head");
    if (trunc.truncated) anyTruncated = true;
    initialGoal = toExtractedTurn(firstHuman, firstHuman.text, trunc);
    initialGoalText = formatTurnLine(initialGoal);
    usedTokens += estimateTokens(`### Initial Task Goal\n${initialGoalText}`) + 2;
  }

  // --- Priority 2: Latest Real Human Input (`truncateMiddle`) ---
  let latestHumanInput: ExtractedDialogueTurn | null =
    lastHuman && !hasDistinctLatestHuman ? initialGoal : null;
  let latestHumanRawText: string | null =
    hasDistinctLatestHuman && lastHuman ? lastHuman.text : null;
  let latestHumanText: string | null = null;

  if (hasDistinctLatestHuman && lastHuman) {
    const remaining = budgetTokens - usedTokens - SECTION_OVERHEAD_TOKENS;
    if (remaining >= 24) {
      const avail = Math.min(latestHumanCap, remaining);
      const prefixTokens = estimateTokens(`${formatTurnLabel(lastHuman)}: `);
      const contentBudget = Math.max(12, avail - prefixTokens);
      const trunc = truncateToTokenBudget(lastHuman.text, contentBudget, "middle");
      if (trunc.truncated) anyTruncated = true;
      latestHumanInput = toExtractedTurn(lastHuman, lastHuman.text, trunc);
      latestHumanText = formatTurnLine(latestHumanInput);
      usedTokens += estimateTokens(`### Latest Human Input\n${latestHumanText}`) + 2;
    } else {
      droppedSections.push("latestHumanInput");
      anyTruncated = true;
    }
  }

  // --- Priority 3: Recent Visible Turns (newest-first selection, chronological output) ---
  // Exclude anchor turns already uniquely emitted in Priority 1 / Priority 2 so we never waste tokens duplicating them.
  const recentCandidates = eligibleTurns.slice(-recentTurnsLimit);
  const filteredRecentCandidates = recentCandidates.filter((turn) => {
    if (firstHuman && turn.turnIndex === firstHuman.turnIndex) {
      return false;
    }
    if (hasDistinctLatestHuman && lastHuman && turn.turnIndex === lastHuman.turnIndex) {
      return false;
    }
    return true;
  });

  // Identify the final assistant turn (always truncated with `truncateTail` so conclusions/questions survive).
  let finalAssistantTurnIndex: number | null = null;
  for (let i = filteredRecentCandidates.length - 1; i >= 0; i--) {
    const candidate = filteredRecentCandidates[i];
    if (candidate && candidate.role === "assistant") {
      finalAssistantTurnIndex = candidate.turnIndex;
      break;
    }
  }

  const selectedRecentReverse: Array<{ extracted: ExtractedDialogueTurn; rawText: string }> = [];
  const recentTokensRemaining = budgetTokens - usedTokens - SECTION_OVERHEAD_TOKENS;
  // Reserve a modest share for Priority 4 only if budget is comfortable and snippets exist.
  const historyReserve =
    rawSnippets.length > 0 && recentTokensRemaining > 400
      ? Math.min(256, Math.floor(recentTokensRemaining * 0.2))
      : 0;
  let recentBudgetPool = Math.max(0, recentTokensRemaining - historyReserve);
  const initialRecentPool = recentBudgetPool;

  if (filteredRecentCandidates.length > 0 && recentBudgetPool >= 20) {
    // Select newest-first so the final assistant reply & most recent turns always win.
    for (let i = filteredRecentCandidates.length - 1; i >= 0; i--) {
      const turn = filteredRecentCandidates[i];
      if (!turn) continue;
      const isFinalAssistant = turn.turnIndex === finalAssistantTurnIndex;
      const label = formatTurnLabel(turn);
      const prefixTokens = estimateTokens(`${label}: `) + 2;

      if (recentBudgetPool <= prefixTokens + 10) {
        if (!droppedSections.includes("olderRecentTurns")) {
          droppedSections.push("olderRecentTurns");
        }
        anyTruncated = true;
        break;
      }

      // Give the final assistant reply 100% of the pool if it's the sole recent turn, or up to 70%
      // when earlier recent turns are also present so one huge reply does not starve turn N-1.
      const finalAssistantCap =
        filteredRecentCandidates.length > 1
          ? Math.max(32, Math.floor(initialRecentPool * 0.7) - prefixTokens)
          : recentBudgetPool - prefixTokens;

      const maxForThisTurn = isFinalAssistant
        ? Math.min(recentBudgetPool - prefixTokens, finalAssistantCap)
        : Math.min(
            recentBudgetPool - prefixTokens,
            Math.max(32, Math.floor(budgetTokens * 0.25) - prefixTokens),
          );

      // Final assistant replies (and assistant replies generally) use `truncateTail`
      // so conclusions, errors, and open questions at the end survive!
      const truncMode: "tail" | "middle" = turn.role === "assistant" ? "tail" : "middle";
      const trunc = truncateToTokenBudget(turn.text, Math.max(10, maxForThisTurn), truncMode);
      const extracted = toExtractedTurn(turn, turn.text, trunc);
      const lineTokens = estimateTokens(formatTurnLine(extracted)) + 1;

      if (lineTokens > recentBudgetPool) {
        if (isFinalAssistant && recentBudgetPool >= 20) {
          const tightTrunc = truncateToTokenBudget(
            turn.text,
            Math.max(8, recentBudgetPool - prefixTokens),
            "tail",
          );
          const tightExtracted = toExtractedTurn(turn, turn.text, tightTrunc);
          if (tightTrunc.truncated) anyTruncated = true;
          selectedRecentReverse.push({ extracted: tightExtracted, rawText: turn.text });
          recentBudgetPool -= estimateTokens(formatTurnLine(tightExtracted)) + 1;
        } else {
          if (!droppedSections.includes("olderRecentTurns")) {
            droppedSections.push("olderRecentTurns");
          }
          anyTruncated = true;
        }
        continue;
      }

      if (trunc.truncated) anyTruncated = true;
      selectedRecentReverse.push({ extracted, rawText: turn.text });
      recentBudgetPool -= lineTokens;
    }
  } else if (filteredRecentCandidates.length > 0) {
    droppedSections.push("recentDialogue");
    anyTruncated = true;
  }

  const recentEntries = selectedRecentReverse.reverse();
  const recentDialogueText =
    recentEntries.length > 0
      ? recentEntries.map((e) => formatTurnLine(e.extracted)).join("\n")
      : null;

  if (recentDialogueText) {
    usedTokens += estimateTokens(`### Recent Visible Turns\n${recentDialogueText}`) + 2;
  }

  // --- Priority 4: Relevant Project History Snippets (lowest priority, trimmed/dropped first) ---
  const projectHistorySnippets: ExtractedHistorySnippet[] = [];
  let historyTokensRemaining = budgetTokens - usedTokens - SECTION_OVERHEAD_TOKENS;

  if (rawSnippets.length > 0) {
    if (historyTokensRemaining < 20) {
      droppedSections.push("projectHistory");
      anyTruncated = true;
    } else {
      for (const snippet of rawSnippets) {
        const prefix = snippet.timestamp ? `- [${snippet.timestamp}] ` : "- ";
        const prefixTokens = estimateTokens(prefix) + 2;
        if (historyTokensRemaining <= prefixTokens + 10) {
          if (!droppedSections.includes("projectHistory")) {
            droppedSections.push("projectHistory");
          }
          anyTruncated = true;
          break;
        }
        const perSnippetCap = Math.min(historyTokensRemaining - prefixTokens, 160);
        const trunc = truncateToTokenBudget(snippet.text, Math.max(10, perSnippetCap), "head");
        const line = `${prefix}${trunc.text}`;
        const lineTokens = estimateTokens(line) + 1;
        if (lineTokens > historyTokensRemaining) {
          if (!droppedSections.includes("projectHistory")) {
            droppedSections.push("projectHistory");
          }
          anyTruncated = true;
          break;
        }
        if (trunc.truncated) anyTruncated = true;
        const item: ExtractedHistorySnippet = {
          text: trunc.text,
          truncated: trunc.truncated,
          omittedChars: trunc.omittedChars,
        };
        if (snippet.timestamp !== undefined) item.timestamp = snippet.timestamp;
        if (snippet.sessionId !== undefined) item.sessionId = snippet.sessionId;
        projectHistorySnippets.push(item);
        historyTokensRemaining -= lineTokens;
      }
    }
  }

  const projectHistoryText: string | null =
    projectHistorySnippets.length > 0
      ? projectHistorySnippets
          .map((s) => `${s.timestamp ? `- [${s.timestamp}] ` : "- "}${s.text}`)
          .join("\n")
      : null;

  // --- Deterministic bottom-up final enforcement pass ---
  // Guarantees `estimateTokens(formatted) <= budgetTokens` by trimming strictly bottom-up:
  // (4) projectHistory -> (3) older recent turns -> (3) recentDialogue -> (2) latestHumanInput -> (1) initialGoal.
  const sections = {
    initialGoal: initialGoalText,
    latestHumanInput: latestHumanText,
    recentDialogue: recentDialogueText,
    projectHistory: projectHistoryText,
  };

  let formatted = renderSections(sections);
  let estimatedTokens = estimateTokens(formatted);

  const pushDropped = (section: DroppedDialogueSection): void => {
    if (!droppedSections.includes(section)) {
      droppedSections.push(section);
    }
    anyTruncated = true;
  };

  // Step 4: Drop history snippets from bottom, then drop section
  while (estimatedTokens > budgetTokens && projectHistorySnippets.length > 0) {
    projectHistorySnippets.pop();
    pushDropped("projectHistory");
    sections.projectHistory =
      projectHistorySnippets.length > 0
        ? projectHistorySnippets
            .map((s) => `${s.timestamp ? `- [${s.timestamp}] ` : "- "}${s.text}`)
            .join("\n")
        : null;
    formatted = renderSections(sections);
    estimatedTokens = estimateTokens(formatted);
  }

  // Step 3a: Drop older recent turns (index 0 = oldest)
  while (estimatedTokens > budgetTokens && recentEntries.length > 1) {
    recentEntries.shift();
    pushDropped("olderRecentTurns");
    sections.recentDialogue = recentEntries.map((e) => formatTurnLine(e.extracted)).join("\n");
    formatted = renderSections(sections);
    estimatedTokens = estimateTokens(formatted);
  }

  // Step 3b: Re-truncate from original text or drop remaining single recent turn (`truncateTail` for assistant)
  if (estimatedTokens > budgetTokens && recentEntries.length === 1) {
    const soleEntry = recentEntries[0];
    if (soleEntry) {
      const withoutRecent = renderSections({ ...sections, recentDialogue: null });
      const room = budgetTokens - estimateTokens(withoutRecent) - SECTION_OVERHEAD_TOKENS;
      const prefixTokens = estimateTokens(`${soleEntry.extracted.label}: `);
      if (room > prefixTokens + 12) {
        const mode: "tail" | "middle" = soleEntry.extracted.role === "assistant" ? "tail" : "middle";
        const trunc = truncateToTokenBudget(soleEntry.rawText, room - prefixTokens, mode);
        soleEntry.extracted.text = trunc.text;
        soleEntry.extracted.truncated = trunc.truncated;
        soleEntry.extracted.omittedChars = trunc.omittedChars;
        if (trunc.truncated) anyTruncated = true;
        sections.recentDialogue = formatTurnLine(soleEntry.extracted);
      } else {
        recentEntries.pop();
        sections.recentDialogue = null;
        pushDropped("recentDialogue");
      }
      formatted = renderSections(sections);
      estimatedTokens = estimateTokens(formatted);
    }
  }

  // Step 2: Re-truncate from original text or drop latestHumanInput (if rendered separately)
  if (
    estimatedTokens > budgetTokens &&
    sections.latestHumanInput &&
    latestHumanInput &&
    latestHumanRawText !== null
  ) {
    const withoutLatest = renderSections({ ...sections, latestHumanInput: null });
    const room = budgetTokens - estimateTokens(withoutLatest) - SECTION_OVERHEAD_TOKENS;
    const prefixTokens = estimateTokens(`${latestHumanInput.label}: `);
    if (room > prefixTokens + 12) {
      const trunc = truncateToTokenBudget(latestHumanRawText, room - prefixTokens, "middle");
      latestHumanInput.text = trunc.text;
      latestHumanInput.truncated = trunc.truncated;
      latestHumanInput.omittedChars = trunc.omittedChars;
      if (trunc.truncated) anyTruncated = true;
      sections.latestHumanInput = formatTurnLine(latestHumanInput);
    } else {
      sections.latestHumanInput = null;
      pushDropped("latestHumanInput");
    }
    formatted = renderSections(sections);
    estimatedTokens = estimateTokens(formatted);
  }

  // Step 1: Re-truncate initialGoal from original text as last resort (`truncateHead`)
  if (
    estimatedTokens > budgetTokens &&
    sections.initialGoal &&
    initialGoal &&
    initialGoalRawText !== null
  ) {
    const room = budgetTokens - SECTION_OVERHEAD_TOKENS;
    const prefixTokens = estimateTokens(`${initialGoal.label}: `);
    if (room > prefixTokens + 8) {
      const trunc = truncateToTokenBudget(initialGoalRawText, room - prefixTokens, "head");
      initialGoal.text = trunc.text;
      initialGoal.truncated = trunc.truncated;
      initialGoal.omittedChars = trunc.omittedChars;
      if (trunc.truncated) anyTruncated = true;
      sections.initialGoal = formatTurnLine(initialGoal);
    } else {
      sections.initialGoal = null;
      pushDropped("initialGoal");
    }
    formatted = renderSections(sections);
    estimatedTokens = estimateTokens(formatted);
  }

  return {
    initialGoal,
    latestHumanInput,
    recentTurns: recentEntries.map((e) => e.extracted),
    projectHistorySnippets,
    formatted,
    sections,
    budgetTokens,
    estimatedTokens,
    truncated: anyTruncated,
    droppedSections,
    totalVisibleTurnsConsidered: eligibleTurns.length,
    excludedTurnsCount,
  };
}
