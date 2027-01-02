/**
 * Human-readable, editable `SOUL.md` preference store with marker-delimited
 * managed sections, strict project-isolation validation, CJK-aware runtime
 * pack budgeting, `asOfTimestamp` leak-free replay filtering, and full
 * audit/undo revision history.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  estimateTokens,
  redactSecrets,
  resolveTabPaths,
  sha256,
  writeFileAtomic,
  type EvidenceRef,
  type SoulCategory,
  type SoulRule,
  type SoulRuleStatus,
} from "../core/index.ts";
import type { TabDatabase } from "../storage/db.ts";

export const SOUL_MARKER_START = "<!-- tab:soul:start -->" as const;
export const SOUL_MARKER_END = "<!-- tab:soul:end -->" as const;

export const SOUL_SECTIONS = [
  "code_quality",
  "testing_verification",
  "autonomy_preferred",
  "human_decision_required",
  "correction_style",
  "continuation_style",
] as const;

export type SoulSectionId = (typeof SOUL_SECTIONS)[number];

export const SOUL_SECTION_META: Readonly<
  Record<SoulSectionId, { title: string; category: SoulCategory; description: string }>
> = {
  code_quality: {
    title: "Code Quality",
    category: "architecture",
    description: "General engineering standards, modularity, and change hygiene.",
  },
  testing_verification: {
    title: "Testing & Verification",
    category: "verification",
    description: "Verification habits, test expectations, and negative-path checks.",
  },
  autonomy_preferred: {
    title: "Autonomy Preferred",
    category: "tooling",
    description: "Safe local actions the user prefers agents to take proactively.",
  },
  human_decision_required: {
    title: "Human Decision Required",
    category: "safety",
    description: "Boundaries where predictions must stop and defer to the human.",
  },
  correction_style: {
    title: "Correction Style",
    category: "communication",
    description: "How the user phrases corrections, constraints, and feedback.",
  },
  continuation_style: {
    title: "Continuation Style",
    category: "workflow",
    description: "How the user paces next steps, scope boundaries, and follow-ups.",
  },
};

const CATEGORY_TO_SECTION: Readonly<Record<SoulCategory, SoulSectionId>> = {
  architecture: "code_quality",
  verification: "testing_verification",
  tooling: "autonomy_preferred",
  safety: "human_decision_required",
  communication: "correction_style",
  workflow: "continuation_style",
};

export function sectionForCategory(category: SoulCategory): SoulSectionId {
  return CATEGORY_TO_SECTION[category];
}

export function categoryForSection(section: SoulSectionId): SoulCategory {
  return SOUL_SECTION_META[section].category;
}

export interface StoredSoulRule extends SoulRule {
  section: SoulSectionId;
}

export interface ProposeSoulRuleInput {
  /** Optional stable ID; derived deterministically from `(section, appliesWhen, action)` when omitted. */
  id?: string;
  section?: SoulSectionId;
  category?: SoulCategory;
  /** Optional canonical scope/slot key for in-place superseding of stale/conflicting rules. */
  slot?: string;
  /** Optional explicit list of stale managed rule IDs superseded in place by this rule. */
  supersedesRuleIds?: readonly string[];
  appliesWhen: string;
  judgment: string;
  action: string;
  exceptions?: string;
  confidence?: number;
  status?: SoulRuleStatus;
  evidence: EvidenceRef[];
  timestamp?: string;
}

export interface SoulIsolationValidation {
  ok: boolean;
  reasons: string[];
}

export interface SoulActionabilityValidation {
  ok: boolean;
  reasons: string[];
}

export interface SoulRevisionEntry {
  revision: number;
  action: "add" | "update" | "revert" | "undo";
  ruleId: string | null;
  summary: string;
  before: StoredSoulRule[] | null;
  after: StoredSoulRule[];
  createdAt: string;
}

export interface SoulMutationResult {
  applied: boolean;
  action: "add" | "update" | "revert" | "rejected" | "dry_run";
  rule?: StoredSoulRule;
  revision?: number;
  /** Rule IDs replaced in place when superseding stale/conflicting rules in the same scope/slot. */
  supersededRuleIds?: string[];
  rejectionReasons?: string[];
}

export interface SoulUndoResult {
  undone: boolean;
  restoredRevision?: number;
  summary?: string;
}

export interface RuntimePackOptions {
  /** Maximum CJK-aware estimated tokens to emit (default 2000). */
  maxTokens?: number;
  /** Exclude managed rules created strictly after this ISO timestamp (leak-free offline replay). */
  asOfTimestamp?: string;
  /** Include manual user notes placed outside managed markers (default true). */
  includeManualNotes?: boolean;
}

export interface RuntimePackResult {
  text: string;
  estimatedTokens: number;
  includedRuleIds: string[];
  droppedRuleIds: string[];
  includedManualNotes: boolean;
}

export interface DeclinedSoulCandidate {
  ruleId: string;
  evidenceFingerprint: string;
  evidenceCount: number;
  declinedAt: string;
  reason?: string;
}

interface PersistedDeclinedState {
  version: 1;
  declined: Record<string, DeclinedSoulCandidate>;
  updatedAt: string;
}

export function computeSoulEvidenceFingerprint(evidence: readonly EvidenceRef[]): string {
  const keys = Array.from(
    new Set(evidence.map((e) => `${e.agent}:${e.sessionId}#${e.messageIndex}`)),
  ).sort();
  return sha256(keys.join("|"));
}

interface PersistedSoulState {
  version: 1;
  revision: number;
  rules: StoredSoulRule[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Strict Project-Isolation Guard
// ---------------------------------------------------------------------------

const ISOLATION_VIOLATION_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "absolute_unix_path",
    pattern:
      /(?:^|[\s`'"(])(?:\/(?:Users|home|var|opt|etc|tmp|srv|mnt|Volumes|private)\/[^\s`'")]+)/,
  },
  {
    name: "absolute_windows_path",
    pattern: /(?:^|[\s`'"(])[A-Za-z]:\\[^\s`'")]+/,
  },
  {
    name: "home_relative_path",
    pattern: /(?:^|[\s`'"(])~\/[A-Za-z0-9._/-]+/,
  },
  {
    name: "repo_url_or_slug",
    pattern: /\b(?:github\.com|gitlab\.com|bitbucket\.org)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i,
  },
  {
    name: "git_branch_name",
    pattern:
      /\b(?:refs\/heads\/[^\s]+|origin\/[A-Za-z0-9._/-]+|(?:feature|feat|fix|hotfix|bugfix|release|chore)\/[A-Za-z0-9._-]{2,})/i,
  },
  {
    name: "issue_or_pr_number",
    pattern: /\b(?:PR|pull\s+request|issue|ticket)\s*#?\d+\b|(?:^|\s)#\d{2,}\b|\b[A-Z]{2,6}-\d{2,}\b/i,
  },
  {
    name: "one_off_task_status",
    pattern:
      /\b(?:currently\s+working\s+on|right\s+now\s+(?:we|i)\s+are|in\s+this\s+(?:pr|sprint|ticket|branch)|today'?s\s+task|currently\s+fixing|current\s+branch\s+is)\b|正在(?:修复|开发|处理)(?:这个|当前)/i,
  },
];

/**
 * Validate that a candidate `SOUL.md` rule is strictly global/portable and
 * contains zero project paths, repo identifiers, secrets, branch names,
 * issue numbers, or one-off task status.
 */
export function validateSoulRuleIsolation(
  input: Pick<ProposeSoulRuleInput, "appliesWhen" | "judgment" | "action" | "exceptions">,
  options: { forbiddenTerms?: readonly string[] } = {},
): SoulIsolationValidation {
  const reasons: string[] = [];
  const fields: Array<[string, string | undefined]> = [
    ["appliesWhen", input.appliesWhen],
    ["judgment", input.judgment],
    ["action", input.action],
    ["exceptions", input.exceptions],
  ];

  const combined = fields
    .map(([, v]) => v?.trim() ?? "")
    .filter(Boolean)
    .join("\n");

  if (!input.appliesWhen.trim() || !input.judgment.trim() || !input.action.trim()) {
    reasons.push("missing_required_fields");
  }

  if (redactSecrets(combined) !== combined) {
    reasons.push("contains_secret_or_credential");
  }

  for (const { name, pattern } of ISOLATION_VIOLATION_PATTERNS) {
    if (pattern.test(combined)) {
      reasons.push(name);
    }
  }

  if (options.forbiddenTerms) {
    const lower = combined.toLowerCase();
    for (const term of options.forbiddenTerms) {
      const needle = term.trim().toLowerCase();
      if (needle.length >= 3 && lower.includes(needle)) {
        reasons.push(`contains_project_specific_term:${term.trim()}`);
      }
    }
  }

  return { ok: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Three Profile Questions ("画像三问") — Actionability & In-Place Superseding
// ---------------------------------------------------------------------------
// Every promoted global SOUL.md rule maps cleanly to:
//   情境/范围 (appliesWhen) → 可核查的信号 (evidence) → 待验证的偏好 (judgment) → 下次具体动作 (action)
// and must pass:
//   1. Portable across tasks/repos? (`validateSoulRuleIsolation`)
//   2. Changes a concrete next action? (`validateSoulRuleActionability`)
//   3. Replaces/supersedes stale conflicting judgment in place? (`findSupersededRuleIndices`)

const VAGUE_TRIGGER_SCOPE_RE =
  /^(?:always|whenever|in\s+general|at\s+all\s+times|after\s+any\s+turn|anytime|every\s+time|generally)\.?$|^(?:总是|任何时候|平时|平时交流时|所有情况|一直)[。.]?$/i;

const PERSONALITY_OR_META_LABEL_RE =
  /\b(?:is\s+a\s+(?:perfectionist|pragmatist|minimalist|senior|experienced|detail-oriented|picky|strict|impatient|fast)|user\s+is\s+(?:smart|careful|thorough|direct|strict|fast|picky|experienced|senior|pragmatic)|personality(?:\s+trait)?|character\s+trait|mindset\s+label)\b|是个(?:完美主义者|老手|资深|严厉|急性子)|性格(?:直接|急躁|严谨|挑剔)|注重细节的(?:人|开发者|工程师)|经验丰富的(?:人|开发者|工程师)/i;

const NON_ACTIONABLE_PLATITUDE_RE =
  /\b(?:write\s+clean(?:,?\s+maintainable)?\s+code|follow\s+(?:engineering\s+)?best\s+practices|be\s+(?:helpful|polite|thoughtful|thorough|careful|smart|nice|proactive)|do\s+a\s+good\s+job|high\s+quality\s+work|keep\s+improving|strive\s+for\s+excellence|respect\s+(?:their|user'?s)\s+(?:high\s+)?standards|adapt\s+to\s+(?:their|user'?s)\s+style)\b|^(?:continue|keep\s+going|be\s+better|do\s+better|handle\s+appropriately)\.?$|保持代码整洁|遵循最佳实践|尽量做好|认真负责|继续加油|好好回复|好好配合|尊重用户习惯/i;

const CONCRETE_NEXT_ACTION_RE =
  /\b(?:suggest|return|emit|run|check|verify|keep|format|restrict|block|abstain|confirm|inspect|scope|prefer|avoid|require|prioritize|include|incorporate|follow|ask|pause|prompt|propose|replace|delete|remove|simplify|challenge|trace|validate|use|match|preserve|skip|stop|limit|narrow|cite|flag|surface|recommend|favor|default)\b|建议|返回|运行|检查|验证|保持|避免|确认|优先|直接|询问|暂停|删除|简化|追问|排查|核查|区分|匹配|限制|不要|先查|先跑|先看|仅|只/i;

/**
 * Validate Question 2 of "画像三问" ("Changes a concrete next action?"):
 * rejects vague personality/meta labels, generic platitudes, catch-all triggers,
 * and actions that do not specify a concrete prediction behavior.
 */
export function validateSoulRuleActionability(
  input: Pick<ProposeSoulRuleInput, "appliesWhen" | "judgment" | "action">,
): SoulActionabilityValidation {
  const reasons: string[] = [];
  const appliesWhen = input.appliesWhen.trim();
  const judgment = input.judgment.trim();
  const action = input.action.trim();

  if (!appliesWhen || !judgment || !action) {
    reasons.push("missing_required_fields");
    return { ok: false, reasons };
  }

  if (VAGUE_TRIGGER_SCOPE_RE.test(appliesWhen)) {
    reasons.push("vague_trigger_scope");
  }

  if (PERSONALITY_OR_META_LABEL_RE.test(judgment) || PERSONALITY_OR_META_LABEL_RE.test(action)) {
    reasons.push("personality_or_meta_label");
  }

  if (NON_ACTIONABLE_PLATITUDE_RE.test(action) || NON_ACTIONABLE_PLATITUDE_RE.test(judgment)) {
    reasons.push("non_actionable_platitude");
  }

  const latinWords = action.match(/[a-z0-9_./:-]{2,}/gi)?.length ?? 0;
  const cjkChars = (action.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const hasSufficientActionSubstance = latinWords >= 2 || cjkChars >= 4;

  if (!hasSufficientActionSubstance || !CONCRETE_NEXT_ACTION_RE.test(action)) {
    reasons.push("missing_concrete_next_action");
  }

  return { ok: reasons.length === 0, reasons };
}

function normalizeScopeTokens(text: string): Set<string> {
  const norm = text
    .toLowerCase()
    .replace(/[`"'“”‘’.,!?;:()[\]{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const stop = new Set([
    "the",
    "a",
    "an",
    "to",
    "of",
    "for",
    "in",
    "on",
    "at",
    "or",
    "and",
    "is",
    "are",
    "be",
    "when",
    "where",
  ]);
  const tokens = new Set<string>();
  for (const tok of norm.split(" ")) {
    if (tok.length >= 2 && !stop.has(tok)) {
      tokens.add(tok);
    }
  }
  const cjkChars = norm.match(/[\u4e00-\u9fff]/g);
  if (cjkChars) {
    for (const ch of cjkChars) tokens.add(ch);
  }
  return tokens;
}

function isEquivalentTriggerScope(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase().replace(/\s+/g, " ");
  const normB = b.trim().toLowerCase().replace(/\s+/g, " ");
  if (normA === normB) return true;

  const setA = normalizeScopeTokens(normA);
  const setB = normalizeScopeTokens(normB);
  if (setA.size < 4 || setB.size < 4) return false;

  let shared = 0;
  for (const tok of setA) {
    if (setB.has(tok)) shared++;
  }
  const union = setA.size + setB.size - shared;
  return union > 0 && shared / union >= 0.75;
}

function resolveEffectiveSlot(rule: { id: string; slot?: string }): string | null {
  const explicit = rule.slot?.trim().toLowerCase();
  if (explicit) return explicit;
  const trimmedId = rule.id.trim().toLowerCase();
  if (trimmedId.startsWith("rule_delta_")) {
    return `continuation.${trimmedId}`;
  }
  return null;
}

function findSupersededRuleIndices(
  rules: readonly StoredSoulRule[],
  candidate: {
    id: string;
    section: SoulSectionId;
    slot?: string;
    appliesWhen: string;
    supersedesRuleIds?: readonly string[];
  },
): number[] {
  const explicitIds = new Set(
    (candidate.supersedesRuleIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const normalizedSlot = resolveEffectiveSlot(candidate);
  const indices: number[] = [];

  for (let i = 0; i < rules.length; i++) {
    const existing = rules[i]!;
    if (existing.id === candidate.id || existing.status === "deprecated") continue;

    if (explicitIds.has(existing.id)) {
      indices.push(i);
      continue;
    }

    const existingSlot = resolveEffectiveSlot(existing);
    if (normalizedSlot && existingSlot && normalizedSlot === existingSlot) {
      indices.push(i);
      continue;
    }

    // If both rules declare distinct explicit (or implicit rule_delta_*) slots, keep them separate.
    if (normalizedSlot && existingSlot && normalizedSlot !== existingSlot) {
      continue;
    }

    if (
      existing.section === candidate.section &&
      isEquivalentTriggerScope(existing.appliesWhen, candidate.appliesWhen)
    ) {
      indices.push(i);
    }
  }

  return indices;
}

// ---------------------------------------------------------------------------
// Markdown Rendering & Manual-Edit Preservation
// ---------------------------------------------------------------------------

const LEGACY_DEFAULT_SOUL_HEADER = `# SOUL.md — Cross-Project Developer Preferences

> Managed by \`tab-intent\`. Manual edits outside \`${SOUL_MARKER_START}\` / \`${SOUL_MARKER_END}\`
> (and manual bullets without a \`[rule_...]\` prefix) are preserved automatically.
> Global rules must remain project-agnostic (no paths, repo names, secrets, or task status).
`;

const PREVIOUS_DEFAULT_SOUL_HEADER = `# SOUL.md — Cross-Project Developer Preferences

> Managed by \`tab-intent\`. Manual edits outside the managed \`tab:soul\` start/end markers
> (and manual bullets without a \`[rule_...]\` prefix) are preserved automatically.
> Global rules must remain project-agnostic (no paths, repo names, secrets, or task status).
`;

const DEFAULT_SOUL_HEADER = `# SOUL.md — Cross-Project Developer Preferences

> Managed by \`tab-intent\`. Manual edits outside the managed \`tab:soul\` start/end markers
> (and manual bullets without a \`[rule_...]\` prefix) are preserved automatically.
> Global rules follow the Three Profile Questions (画像三问):
> \`情境/范围 (When) -> 可核查的信号 (Evidence) -> 待验证的偏好 (Judgment) -> 下次具体动作 (Action)\`
> 1. Portable across tasks/repos (no paths, repo names, secrets, or task status).
> 2. Changes a concrete next action (no vague personality/meta labels).
> 3. Replaces/supersedes stale conflicting judgment in place.
`;

function stripDefaultSoulHeader(prefix: string): string {
  const normalized = prefix.replace(/\r\n?/g, "\n");
  return normalized
    .replace(DEFAULT_SOUL_HEADER.trimEnd(), "")
    .replace(PREVIOUS_DEFAULT_SOUL_HEADER.trimEnd(), "")
    .replace(LEGACY_DEFAULT_SOUL_HEADER.trimEnd(), "")
    .trim();
}

const STATUS_RANK: Readonly<Record<SoulRuleStatus, number>> = {
  confirmed: 3,
  emerging: 2,
  hypothesis: 1,
  deprecated: 0,
};

function compareRulesDeterministic(a: StoredSoulRule, b: StoredSoulRule): number {
  const statusDiff = STATUS_RANK[b.status] - STATUS_RANK[a.status];
  if (statusDiff !== 0) return statusDiff;
  if (b.confidence !== a.confidence) return b.confidence - a.confidence;
  if (b.evidenceCount !== a.evidenceCount) return b.evidenceCount - a.evidenceCount;
  return a.id.localeCompare(b.id);
}

function formatEvidenceCitations(evidence: readonly EvidenceRef[]): string {
  if (evidence.length === 0) return "";
  const cites = evidence
    .slice(0, 6)
    .map((e) => `${e.agent}:${e.sessionId}#${e.messageIndex}`);
  const suffix = evidence.length > 6 ? `, +${evidence.length - 6} more` : "";
  return ` *(sources: ${cites.join(", ")}${suffix})*`;
}

function formatManagedRuleLine(rule: StoredSoulRule): string {
  const conf = rule.confidence.toFixed(2);
  const exc = rule.exceptions?.trim() ? ` | **Unless:** ${rule.exceptions.trim()}` : "";
  const sources = formatEvidenceCitations(rule.evidence);
  return `- **[${rule.id}]** _(${rule.status}, conf=${conf}, evidence=${rule.evidenceCount})_ **When:** ${rule.appliesWhen.trim()} | **Judgment:** ${rule.judgment.trim()} | **Action:** ${rule.action.trim()}${exc}${sources}`;
}

interface ParsedSoulFile {
  prefix: string;
  suffix: string;
  manualSectionBullets: Record<SoulSectionId, string[]>;
}

function createEmptyManualBullets(): Record<SoulSectionId, string[]> {
  return {
    code_quality: [],
    testing_verification: [],
    autonomy_preferred: [],
    human_decision_required: [],
    correction_style: [],
    continuation_style: [],
  };
}

function parseExistingSoulFile(content: string): ParsedSoulFile {
  const manualSectionBullets = createEmptyManualBullets();
  const lines = content.split(/\r?\n/);

  let startLineIdx = -1;
  let endLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (startLineIdx === -1) {
      if (trimmed === SOUL_MARKER_START) {
        startLineIdx = i;
      }
    } else if (trimmed === SOUL_MARKER_END) {
      endLineIdx = i;
      break;
    }
  }

  if (startLineIdx === -1 || endLineIdx === -1 || endLineIdx < startLineIdx) {
    return {
      prefix: content.trimEnd(),
      suffix: "",
      manualSectionBullets,
    };
  }

  const prefix = lines.slice(0, startLineIdx).join("\n").trimEnd();
  const managedLines = lines.slice(startLineIdx + 1, endLineIdx);
  const suffix = lines.slice(endLineIdx + 1).join("\n").trim();

  // Preserve any handwritten user bullets added inside managed section headings
  let currentSection: SoulSectionId | null = null;
  for (const rawLine of managedLines) {
    const headingMatch = /^##\s+.*?\(`([a-z_]+)`\)\s*$/.exec(rawLine.trim());
    if (headingMatch?.[1] && (SOUL_SECTIONS as readonly string[]).includes(headingMatch[1])) {
      currentSection = headingMatch[1] as SoulSectionId;
      continue;
    }
    if (
      currentSection &&
      /^\s*-\s+/.test(rawLine) &&
      !/^\s*-\s+\*\*\[rule_/.test(rawLine) &&
      !/^\s*-\s+\*\*\[[^\]]+\]\*\*\s+_\((?:confirmed|emerging|hypothesis|deprecated),\s*conf=/.test(rawLine)
    ) {
      manualSectionBullets[currentSection].push(rawLine.trimEnd());
    }
  }

  return { prefix, suffix, manualSectionBullets };
}

function renderManagedBlock(
  rules: readonly StoredSoulRule[],
  revision: number,
  manualSectionBullets: Record<SoulSectionId, string[]>,
): string {
  const active = rules.filter((r) => r.status !== "deprecated");
  const lines: string[] = [
    SOUL_MARKER_START,
    `<!-- tab:soul:revision=${revision} -->`,
  ];

  for (const section of SOUL_SECTIONS) {
    const meta = SOUL_SECTION_META[section];
    const sectionRules = active
      .filter((r) => r.section === section)
      .sort(compareRulesDeterministic);
    const manualLines = manualSectionBullets[section];

    lines.push("", `## ${meta.title} (\`${section}\`)`, "");
    if (sectionRules.length === 0 && manualLines.length === 0) {
      lines.push("_No rules yet._");
      continue;
    }
    for (const rule of sectionRules) {
      lines.push(formatManagedRuleLine(rule));
    }
    for (const manual of manualLines) {
      lines.push(manual);
    }
  }

  lines.push("", SOUL_MARKER_END);
  return lines.join("\n");
}

function renderFullSoulMarkdown(
  existingContent: string | null,
  rules: readonly StoredSoulRule[],
  revision: number,
): string {
  const parsed = existingContent
    ? parseExistingSoulFile(existingContent)
    : {
        prefix: DEFAULT_SOUL_HEADER.trimEnd(),
        suffix: "",
        manualSectionBullets: createEmptyManualBullets(),
      };

  const prefix = parsed.prefix.trim() ? parsed.prefix.trimEnd() : DEFAULT_SOUL_HEADER.trimEnd();
  const managed = renderManagedBlock(rules, revision, parsed.manualSectionBullets);
  const parts = [prefix, managed];
  if (parsed.suffix.trim()) {
    parts.push(parsed.suffix.trim());
  }
  return `${parts.join("\n\n")}\n`;
}

function mergeEvidence(
  existing: readonly EvidenceRef[],
  incoming: readonly EvidenceRef[],
): EvidenceRef[] {
  const byKey = new Map<string, EvidenceRef>();
  for (const item of [...existing, ...incoming]) {
    const key = `${item.agent}:${item.sessionId}#${item.messageIndex}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        ...item,
        excerpt: item.excerpt ? redactSecrets(item.excerpt).slice(0, 160) : undefined,
      });
    }
  }
  return [...byKey.values()];
}

function deriveRuleStatus(
  evidence: readonly EvidenceRef[],
  projectKeys: readonly string[],
  explicit?: SoulRuleStatus,
): SoulRuleStatus {
  if (explicit === "deprecated") return "deprecated";
  if (explicit === "confirmed") return "confirmed";
  const distinctSessions = new Set(evidence.map((e) => `${e.agent}:${e.sessionId}`)).size;
  if (projectKeys.length >= 2 && evidence.length >= 3) return "confirmed";
  if (distinctSessions >= 2 || evidence.length >= 2) return "emerging";
  return explicit ?? "hypothesis";
}

function computeRuleId(section: SoulSectionId, appliesWhen: string, action: string): string {
  const normalized = `${section}:${appliesWhen.trim().toLowerCase()}:${action.trim().toLowerCase()}`;
  return `rule_${sha256(normalized).slice(0, 10)}`;
}

// ---------------------------------------------------------------------------
// SoulStore
// ---------------------------------------------------------------------------

export interface SoulStoreOptions {
  soulPath?: string;
  /** Optional SQLite database for durable `soul_revisions` audit log. */
  db?: TabDatabase;
  /** Optional lock acquisition timeout in ms (default 5000). */
  lockTimeoutMs?: number;
  /** Optional stale lockfile TTL in ms (default 15000). */
  lockStaleMs?: number;
}

export class SoulStore {
  readonly soulPath: string;
  readonly statePath: string;
  readonly declinedPath: string;
  private readonly db?: TabDatabase;
  private readonly fileRevisionsPath: string;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;

  constructor(options: SoulStoreOptions = {}) {
    const defaultPaths = resolveTabPaths();
    this.soulPath = options.soulPath ?? defaultPaths.soulPath;
    const baseDir = dirname(this.soulPath);
    this.statePath = join(baseDir, "state", "soul-state.json");
    this.declinedPath = join(baseDir, "state", "soul-declined.json");
    this.fileRevisionsPath = join(baseDir, "state", "soul-revisions.json");
    this.lockPath = join(baseDir, "state", "soul-state.lock");
    this.db = options.db;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.lockStaleMs = options.lockStaleMs ?? 15_000;
  }

  private withFileLock<T>(fn: () => T): T {
    mkdirSync(dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + this.lockTimeoutMs;
    const staleMs = this.lockStaleMs;
    let fd: number | null = null;

    while (fd === null) {
      try {
        fd = openSync(this.lockPath, "wx", 0o600);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") throw err;

        let shouldRetryImmediately = false;
        try {
          const st = statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > staleMs) {
            // Serialize stale-lock reaping with a secondary exclusive lock so
            // concurrent contenders cannot unlink another process's newly acquired live lock.
            const reapLockPath = `${this.lockPath}.reap`;
            let reapFd: number | null = null;
            try {
              try {
                reapFd = openSync(reapLockPath, "wx", 0o600);
              } catch (reapErr) {
                const reapCode = (reapErr as NodeJS.ErrnoException | undefined)?.code;
                if (reapCode === "EEXIST") {
                  // Reap a stale `.reap` lockfile left behind by a crashed reaper.
                  try {
                    const reapSt = statSync(reapLockPath);
                    if (Date.now() - reapSt.mtimeMs > staleMs) {
                      unlinkSync(reapLockPath);
                      reapFd = openSync(reapLockPath, "wx", 0o600);
                    }
                  } catch {
                    // Another process is actively reaping or already removed reapLockPath
                  }
                }
              }

              if (reapFd !== null) {
                const rechecked = statSync(this.lockPath);
                if (Date.now() - rechecked.mtimeMs > staleMs) {
                  unlinkSync(this.lockPath);
                  shouldRetryImmediately = true;
                }
              }
            } catch {
              // Another process is reaping or the lock was already released
            } finally {
              if (reapFd !== null) {
                try {
                  closeSync(reapFd);
                } catch {
                  // Ignore close error
                }
                try {
                  unlinkSync(reapLockPath);
                } catch {
                  // Ignore unlink error
                }
              }
            }
          }
        } catch (statErr) {
          const statCode = (statErr as NodeJS.ErrnoException | undefined)?.code;
          if (statCode === "ENOENT") {
            shouldRetryImmediately = true;
          }
        }

        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for SoulStore lock at ${this.lockPath}`);
        }
        if (shouldRetryImmediately) {
          continue;
        }
        const sleepUntil = Date.now() + 10;
        while (Date.now() < sleepUntil) {
          // Short bounded spin for standalone lockfile contention
        }
      }
    }

    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Ignore unlink error
      }
    }
  }

  private runSerialized<T>(fn: () => T): T {
    if (this.db) {
      return this.db.transaction(fn);
    }
    return this.withFileLock(fn);
  }

  private readFileState(): PersistedSoulState {
    if (!existsSync(this.statePath)) {
      return {
        version: 1,
        revision: 0,
        rules: [],
        updatedAt: new Date(0).toISOString(),
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as PersistedSoulState;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.rules)) {
        return parsed;
      }
    } catch {
      // Corrupt state falls back cleanly rather than crashing host hooks
    }
    return {
      version: 1,
      revision: 0,
      rules: [],
      updatedAt: new Date(0).toISOString(),
    };
  }

  private readState(): PersistedSoulState {
    if (this.db) {
      const row = this.db.get<{
        revision: number;
        rules_json: string;
        updated_at: string;
      }>("SELECT revision, rules_json, updated_at FROM soul_state WHERE id = 1");
      if (row) {
        try {
          const parsedRules = JSON.parse(row.rules_json);
          if (Array.isArray(parsedRules)) {
            return {
              version: 1,
              revision: row.revision,
              rules: parsedRules as StoredSoulRule[],
              updatedAt: row.updated_at,
            };
          }
        } catch {
          // Fall through to empty state
        }
      }
      // One-time migration from legacy soul-state.json if present
      if (existsSync(this.statePath)) {
        return this.readFileState();
      }
      return {
        version: 1,
        revision: 0,
        rules: [],
        updatedAt: new Date(0).toISOString(),
      };
    }
    return this.readFileState();
  }

  private writeStateOnly(state: PersistedSoulState): void {
    if (this.db) {
      this.db.run(
        `INSERT OR REPLACE INTO soul_state (id, revision, rules_json, updated_at)
         VALUES (1, ?, ?, ?)`,
        [state.revision, JSON.stringify(state.rules), state.updatedAt],
      );
    } else {
      writeFileAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
    }
  }

  private syncSoulMarkdown(state?: PersistedSoulState): void {
    const writeMarkdown = (): void => {
      // When backed by SQLite, always render from the latest committed DB snapshot
      // inside the file lock so concurrent processes cannot overwrite SOUL.md out of order
      // or clobber manual user edits outside markers.
      const committed = this.db ? this.readState() : (state ?? this.readState());
      const existingMd = existsSync(this.soulPath)
        ? readFileSync(this.soulPath, "utf8")
        : null;
      const rendered = renderFullSoulMarkdown(existingMd, committed.rules, committed.revision);
      writeFileAtomic(this.soulPath, rendered, 0o600);
    };

    if (this.db) {
      this.withFileLock(writeMarkdown);
    } else {
      // Standalone file-backed mutations already hold `this.withFileLock` via `runSerialized`.
      writeMarkdown();
    }
  }

  private appendRevision(entry: Omit<SoulRevisionEntry, "revision">): number {
    if (this.db) {
      const res = this.db.run(
        `INSERT INTO soul_revisions (action, rule_id, summary, before_json, after_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.action,
          entry.ruleId,
          entry.summary,
          entry.before ? JSON.stringify(entry.before) : null,
          JSON.stringify(entry.after),
          entry.createdAt,
        ],
      );
      return Number(res.lastInsertRowid);
    }

    const existing = this.readFileRevisions();
    const nextRev = (existing[existing.length - 1]?.revision ?? 0) + 1;
    const full: SoulRevisionEntry = { revision: nextRev, ...entry };
    existing.push(full);
    writeFileAtomic(this.fileRevisionsPath, `${JSON.stringify(existing.slice(-200), null, 2)}\n`, 0o600);
    return nextRev;
  }

  private readFileRevisions(): SoulRevisionEntry[] {
    if (!existsSync(this.fileRevisionsPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.fileRevisionsPath, "utf8"));
      return Array.isArray(parsed) ? (parsed as SoulRevisionEntry[]) : [];
    } catch {
      return [];
    }
  }

  /** Ensure `SOUL.md` exists on disk with all 6 sections initialized. */
  ensureInitialized(): void {
    if (!existsSync(this.soulPath)) {
      let committedState: PersistedSoulState | null = null;
      this.runSerialized(() => {
        if (!existsSync(this.soulPath)) {
          const state = this.readState();
          this.writeStateOnly(state);
          committedState = state;
          if (!this.db) {
            this.syncSoulMarkdown(state);
          }
        }
      });
      if (this.db && committedState) {
        this.syncSoulMarkdown(committedState);
      }
    }
  }

  private readAllRevisionsAscending(): SoulRevisionEntry[] {
    if (this.db) {
      const rows = this.db.all<{
        revision: number;
        action: string;
        rule_id: string | null;
        summary: string;
        before_json: string | null;
        after_json: string | null;
        created_at: string;
      }>("SELECT * FROM soul_revisions ORDER BY created_at ASC, revision ASC");

      return rows.map((r) => ({
        revision: r.revision,
        action: r.action as SoulRevisionEntry["action"],
        ruleId: r.rule_id,
        summary: r.summary,
        before: r.before_json ? (JSON.parse(r.before_json) as StoredSoulRule[]) : null,
        after: r.after_json ? (JSON.parse(r.after_json) as StoredSoulRule[]) : [],
        createdAt: r.created_at,
      }));
    }

    return [...this.readFileRevisions()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.revision - b.revision,
    );
  }

  /**
   * Reconstruct the exact rule snapshot as of `asOfTimestamp` using recorded
   * `soul_revisions` snapshots (falling back to filtering `updatedAt <= asOfTimestamp`
   * and evidence timestamps so future updates to pre-existing rules never leak).
   */
  private reconstructRulesAsOf(asOfTimestamp: string): StoredSoulRule[] {
    const revisions = this.readAllRevisionsAscending();
    let snapshot: StoredSoulRule[];

    if (revisions.length > 0) {
      let latestAtOrBefore: SoulRevisionEntry | null = null;
      for (const rev of revisions) {
        if (rev.createdAt <= asOfTimestamp) {
          latestAtOrBefore = rev;
        } else {
          break;
        }
      }
      if (latestAtOrBefore) {
        snapshot = structuredClone(latestAtOrBefore.after);
      } else if (revisions[0]?.before) {
        snapshot = structuredClone(revisions[0].before);
      } else {
        snapshot = [];
      }
    } else {
      snapshot = structuredClone(this.readState().rules);
    }

    const filtered: StoredSoulRule[] = [];
    for (const rule of snapshot) {
      if (rule.createdAt > asOfTimestamp || rule.updatedAt > asOfTimestamp) {
        continue;
      }
      const filteredEvidence = rule.evidence.filter(
        (e) => !e.timestamp || e.timestamp <= asOfTimestamp,
      );
      const filteredProjects =
        filteredEvidence.length > 0
          ? Array.from(new Set(filteredEvidence.map((e) => e.projectKey)))
          : rule.projectKeys;
      filtered.push({
        ...rule,
        evidence: filteredEvidence,
        evidenceCount:
          rule.evidence.length > 0 ? filteredEvidence.length : rule.evidenceCount,
        projectKeys: filteredProjects,
      });
    }
    return filtered;
  }

  /** List stored `SOUL.md` rules with optional section, deprecation, and replay-timestamp filters. */
  listRules(
    options: {
      section?: SoulSectionId;
      includeDeprecated?: boolean;
      asOfTimestamp?: string;
    } = {},
  ): StoredSoulRule[] {
    const rules = options.asOfTimestamp
      ? this.reconstructRulesAsOf(options.asOfTimestamp)
      : this.readState().rules;
    return rules
      .filter((r) => {
        if (!options.includeDeprecated && r.status === "deprecated") return false;
        if (options.section && r.section !== options.section) return false;
        return true;
      })
      .sort(compareRulesDeterministic);
  }

  getRule(ruleId: string, options: { asOfTimestamp?: string } = {}): StoredSoulRule | null {
    const rules = options.asOfTimestamp
      ? this.reconstructRulesAsOf(options.asOfTimestamp)
      : this.readState().rules;
    return rules.find((r) => r.id === ruleId) ?? null;
  }

  private readDeclinedState(): PersistedDeclinedState {
    if (!existsSync(this.declinedPath)) {
      return {
        version: 1,
        declined: {},
        updatedAt: new Date(0).toISOString(),
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.declinedPath, "utf8")) as PersistedDeclinedState;
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.declined &&
        typeof parsed.declined === "object" &&
        !Array.isArray(parsed.declined)
      ) {
        return parsed;
      }
    } catch {
      // Corrupt declined state falls back cleanly rather than blocking review/calibration
    }
    return {
      version: 1,
      declined: {},
      updatedAt: new Date(0).toISOString(),
    };
  }

  listDeclinedCandidates(): DeclinedSoulCandidate[] {
    return Object.values(this.readDeclinedState().declined).sort((a, b) =>
      a.ruleId.localeCompare(b.ruleId),
    );
  }

  getDeclinedCandidate(ruleId: string): DeclinedSoulCandidate | null {
    return this.readDeclinedState().declined[ruleId] ?? null;
  }

  isCandidateDeclined(ruleId: string, evidence: readonly EvidenceRef[]): boolean {
    const entry = this.getDeclinedCandidate(ruleId);
    if (!entry) return false;
    return entry.evidenceFingerprint === computeSoulEvidenceFingerprint(evidence);
  }

  declineCandidate(
    ruleId: string,
    evidence: readonly EvidenceRef[],
    reason?: string,
  ): DeclinedSoulCandidate {
    return this.withFileLock(() => {
      const state = this.readDeclinedState();
      const now = new Date().toISOString();
      const entry: DeclinedSoulCandidate = {
        ruleId,
        evidenceFingerprint: computeSoulEvidenceFingerprint(evidence),
        evidenceCount: evidence.length,
        declinedAt: now,
        ...(reason ? { reason } : {}),
      };
      state.declined[ruleId] = entry;
      state.updatedAt = now;
      writeFileAtomic(this.declinedPath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
      return entry;
    });
  }

  clearDeclinedCandidate(ruleId: string): boolean {
    return this.withFileLock(() => {
      const state = this.readDeclinedState();
      if (!(ruleId in state.declined)) {
        return false;
      }
      delete state.declined[ruleId];
      state.updatedAt = new Date().toISOString();
      writeFileAtomic(this.declinedPath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
      return true;
    });
  }

  /**
   * Propose (dryRun) or apply (insert/merge/supersede) a global preference rule to `SOUL.md`.
   * Enforces the Three Profile Questions ("画像三问"):
   * 1. Strict project isolation (`validateSoulRuleIsolation`)
   * 2. Concrete actionable next-step guidance (`validateSoulRuleActionability`)
   * 3. In-place superseding of stale conflicting rules in the same scope/slot
   * and logs a full before/after revision for undo.
   */
  proposeOrApplyRule(
    input: ProposeSoulRuleInput,
    options: {
      dryRun?: boolean;
      forbiddenTerms?: readonly string[];
      /** Internal/test-only escape hatch for seeding degraded drift-audit fixtures. */
      skipActionabilityCheck?: boolean;
    } = {},
  ): SoulMutationResult {
    const isolation = validateSoulRuleIsolation(input, {
      forbiddenTerms: options.forbiddenTerms,
    });
    const actionability = options.skipActionabilityCheck
      ? { ok: true, reasons: [] as string[] }
      : validateSoulRuleActionability(input);

    if (!isolation.ok || !actionability.ok) {
      return {
        applied: false,
        action: "rejected",
        rejectionReasons: Array.from(new Set([...isolation.reasons, ...actionability.reasons])),
      };
    }

    const section: SoulSectionId =
      input.section ?? (input.category ? sectionForCategory(input.category) : "continuation_style");
    const category: SoulCategory = input.category ?? categoryForSection(section);
    const ruleId = input.id?.trim() || computeRuleId(section, input.appliesWhen, input.action);
    const slot = input.slot?.trim() || undefined;
    const now = input.timestamp ?? new Date().toISOString();

    const computeMutation = (
      state: PersistedSoulState,
    ): {
      beforeRules: StoredSoulRule[];
      nextRules: StoredSoulRule[];
      nextRule: StoredSoulRule;
      action: "add" | "update";
      supersededRuleIds: string[];
    } => {
      const beforeRules = structuredClone(state.rules);
      const existingIdx = state.rules.findIndex((r) => r.id === ruleId);
      const effectiveSlot = slot ?? (existingIdx >= 0 ? state.rules[existingIdx]!.slot : undefined);
      const supersededIndices = findSupersededRuleIndices(state.rules, {
        id: ruleId,
        section,
        slot: effectiveSlot,
        appliesWhen: input.appliesWhen,
        supersedesRuleIds: input.supersedesRuleIds,
      });
      const supersededRuleIds = supersededIndices.map((idx) => state.rules[idx]!.id);
      const supersededIdxSet = new Set(supersededIndices);

      let nextRule: StoredSoulRule;
      let action: "add" | "update";

      if (existingIdx >= 0) {
        const existing = state.rules[existingIdx]!;
        const mergedEvidence = mergeEvidence(existing.evidence, input.evidence);
        const mergedProjects = Array.from(
          new Set([...existing.projectKeys, ...mergedEvidence.map((e) => e.projectKey)]),
        );
        const nextConfidence = Math.min(
          0.99,
          Math.max(
            existing.confidence,
            input.confidence ?? Math.min(0.95, 0.55 + mergedEvidence.length * 0.1),
          ),
        );
        const nextStatus = deriveRuleStatus(
          mergedEvidence,
          mergedProjects,
          input.status ?? (existing.status === "confirmed" ? "confirmed" : undefined),
        );

        nextRule = {
          ...existing,
          section,
          category,
          slot: slot ?? existing.slot,
          appliesWhen: input.appliesWhen.trim(),
          judgment: input.judgment.trim(),
          action: input.action.trim(),
          exceptions: input.exceptions?.trim() || existing.exceptions,
          confidence: Number(nextConfidence.toFixed(3)),
          status: nextStatus,
          evidence: mergedEvidence,
          evidenceCount: mergedEvidence.length,
          projectKeys: mergedProjects,
          updatedAt: now,
        };
        action = "update";
      } else {
        const mergedEvidence = mergeEvidence([], input.evidence);
        const mergedProjects = Array.from(new Set(mergedEvidence.map((e) => e.projectKey)));
        const confidence = Math.min(
          0.99,
          Math.max(0.1, input.confidence ?? Math.min(0.9, 0.5 + mergedEvidence.length * 0.1)),
        );
        const status = deriveRuleStatus(mergedEvidence, mergedProjects, input.status);

        nextRule = {
          id: ruleId,
          section,
          category,
          ...(slot ? { slot } : {}),
          appliesWhen: input.appliesWhen.trim(),
          judgment: input.judgment.trim(),
          action: input.action.trim(),
          exceptions: input.exceptions?.trim() || undefined,
          confidence: Number(confidence.toFixed(3)),
          status,
          evidence: mergedEvidence,
          evidenceCount: mergedEvidence.length,
          projectKeys: mergedProjects,
          createdAt: now,
          updatedAt: now,
        };
        action = supersededIndices.length > 0 ? "update" : "add";
      }

      const nextRules: StoredSoulRule[] = [];
      let inserted = false;
      const firstSupersededIdx = supersededIndices[0] ?? -1;

      for (let i = 0; i < state.rules.length; i++) {
        if (i === existingIdx) {
          nextRules.push(nextRule);
          inserted = true;
          continue;
        }
        if (supersededIdxSet.has(i)) {
          if (existingIdx === -1 && i === firstSupersededIdx && !inserted) {
            nextRules.push(nextRule);
            inserted = true;
          }
          continue;
        }
        nextRules.push(structuredClone(state.rules[i]!));
      }

      if (!inserted) {
        nextRules.push(nextRule);
      }

      return { beforeRules, nextRules, nextRule, action, supersededRuleIds };
    };

    if (options.dryRun) {
      const { nextRule, supersededRuleIds } = computeMutation(this.readState());
      return {
        applied: false,
        action: "dry_run",
        rule: nextRule,
        ...(supersededRuleIds.length > 0 ? { supersededRuleIds } : {}),
      };
    }

    let committedState: PersistedSoulState | null = null;
    const result = this.runSerialized(() => {
      const state = this.readState();
      const { beforeRules, nextRules, nextRule, action, supersededRuleIds } = computeMutation(state);

      const summary =
        supersededRuleIds.length > 0
          ? `supersede rule(s) [${supersededRuleIds.join(", ")}] with ${nextRule.id} (${section}): ${nextRule.judgment}`
          : `${action} rule ${nextRule.id} (${section}): ${nextRule.judgment}`;

      const revision = this.appendRevision({
        action,
        ruleId: nextRule.id,
        summary,
        before: beforeRules,
        after: nextRules,
        createdAt: now,
      });

      const nextState: PersistedSoulState = {
        version: 1,
        revision,
        rules: nextRules,
        updatedAt: now,
      };
      this.writeStateOnly(nextState);
      committedState = nextState;
      if (!this.db) {
        this.syncSoulMarkdown(nextState);
      }

      return {
        applied: true,
        action,
        rule: nextRule,
        revision,
        ...(supersededRuleIds.length > 0 ? { supersededRuleIds } : {}),
      } satisfies SoulMutationResult;
    });

    if (this.db && committedState) {
      this.syncSoulMarkdown(committedState);
    }
    return result;
  }

  /**
   * Revert (remove) a specific managed rule by ID and record a revision entry.
   */
  revertRule(ruleId: string, reason = "user reverted rule"): SoulMutationResult {
    let committedState: PersistedSoulState | null = null;
    const result = this.runSerialized(() => {
      const state = this.readState();
      const idx = state.rules.findIndex((r) => r.id === ruleId);
      if (idx === -1) {
        return {
          applied: false,
          action: "rejected",
          rejectionReasons: ["rule_not_found"],
        } satisfies SoulMutationResult;
      }

      const beforeRules = structuredClone(state.rules);
      const removed = state.rules[idx]!;
      const nextRules = state.rules.filter((r) => r.id !== ruleId);
      const now = new Date().toISOString();

      const revision = this.appendRevision({
        action: "revert",
        ruleId,
        summary: `revert rule ${ruleId}: ${reason}`,
        before: beforeRules,
        after: nextRules,
        createdAt: now,
      });

      const nextState: PersistedSoulState = {
        version: 1,
        revision,
        rules: nextRules,
        updatedAt: now,
      };
      this.writeStateOnly(nextState);
      committedState = nextState;
      if (!this.db) {
        this.syncSoulMarkdown(nextState);
      }

      return {
        applied: true,
        action: "revert",
        rule: removed,
        revision,
      } satisfies SoulMutationResult;
    });

    if (this.db && committedState) {
      this.syncSoulMarkdown(committedState);
    }
    return result;
  }

  /**
   * Undo the most recent un-undone `SOUL.md` mutation by restoring its recorded `before` snapshot.
   */
  undoLastChange(): SoulUndoResult {
    let committedState: PersistedSoulState | null = null;
    const result = this.runSerialized(() => {
      const revisions = this.listRevisions(200);
      const undoneRevisions = new Set<number>();
      for (const rev of revisions) {
        if (rev.action === "undo") {
          const match = /^undo revision #(\d+)\b/.exec(rev.summary);
          if (match?.[1]) {
            undoneRevisions.add(Number.parseInt(match[1], 10));
          }
        }
      }
      const target = revisions.find(
        (r) => r.action !== "undo" && r.before !== null && !undoneRevisions.has(r.revision),
      );
      if (!target || !target.before) {
        return { undone: false } satisfies SoulUndoResult;
      }

      const state = this.readState();
      const beforeUndo = structuredClone(state.rules);
      const restoredRules = structuredClone(target.before);
      const now = new Date().toISOString();

      const rev = this.appendRevision({
        action: "undo",
        ruleId: target.ruleId,
        summary: `undo revision #${target.revision} (${target.summary})`,
        before: beforeUndo,
        after: restoredRules,
        createdAt: now,
      });

      const nextState: PersistedSoulState = {
        version: 1,
        revision: rev,
        rules: restoredRules,
        updatedAt: now,
      };
      this.writeStateOnly(nextState);
      committedState = nextState;
      if (!this.db) {
        this.syncSoulMarkdown(nextState);
      }

      return {
        undone: true,
        restoredRevision: rev,
        summary: `Reverted revision #${target.revision}: ${target.summary}`,
      } satisfies SoulUndoResult;
    });

    if (this.db && committedState) {
      this.syncSoulMarkdown(committedState);
    }
    return result;
  }

  /** Return recent `SOUL.md` audit revisions (newest first). */
  listRevisions(limit = 20): SoulRevisionEntry[] {
    if (this.db) {
      const rows = this.db.all<{
        revision: number;
        action: string;
        rule_id: string | null;
        summary: string;
        before_json: string | null;
        after_json: string | null;
        created_at: string;
      }>("SELECT * FROM soul_revisions ORDER BY revision DESC LIMIT ?", [limit]);

      return rows.map((r) => ({
        revision: r.revision,
        action: r.action as SoulRevisionEntry["action"],
        ruleId: r.rule_id,
        summary: r.summary,
        before: r.before_json ? (JSON.parse(r.before_json) as StoredSoulRule[]) : null,
        after: r.after_json ? (JSON.parse(r.after_json) as StoredSoulRule[]) : [],
        createdAt: r.created_at,
      }));
    }

    return this.readFileRevisions().reverse().slice(0, limit);
  }

  /**
   * Compile a deterministic, CJK-aware token-budgeted Runtime Pack for
   * injection into the Form A prediction prompt.
   *
   * Supports `asOfTimestamp` so offline historical replay never leaks future
   * preferences back into past turns.
   */
  renderRuntimePack(options: RuntimePackOptions = {}): RuntimePackResult {
    const maxTokens = Math.max(100, options.maxTokens ?? 2_000);
    const includeManualNotes = options.includeManualNotes ?? true;

    const existingMd = existsSync(this.soulPath)
      ? readFileSync(this.soulPath, "utf8")
      : null;

    let manualNotes = "";
    if (includeManualNotes && existingMd) {
      const parsed = parseExistingSoulFile(existingMd);
      const customParts: string[] = [];
      // Exclude default boilerplate header lines (both current and legacy); keep user-authored prose/bullets outside markers
      const nonDefaultPrefix = stripDefaultSoulHeader(parsed.prefix);
      if (nonDefaultPrefix) customParts.push(nonDefaultPrefix);
      for (const section of SOUL_SECTIONS) {
        const bullets = parsed.manualSectionBullets[section];
        if (bullets.length > 0) {
          customParts.push(`### ${SOUL_SECTION_META[section].title} (manual)\n${bullets.join("\n")}`);
        }
      }
      if (parsed.suffix.trim()) customParts.push(parsed.suffix.trim());
      manualNotes = customParts.join("\n\n").trim();
    }

    const candidates = this.listRules({
      includeDeprecated: false,
      asOfTimestamp: options.asOfTimestamp,
    });

    const includedRuleIds: string[] = [];
    const droppedRuleIds: string[] = [];
    const bySection = new Map<SoulSectionId, string[]>();

    let includedManualNotes = false;
    const baseParts: string[] = [];
    if (manualNotes) {
      const manualSection = `### User Manual Notes\n${manualNotes}`;
      if (estimateTokens(manualSection) <= Math.floor(maxTokens * 0.5)) {
        baseParts.push(manualSection);
        includedManualNotes = true;
      }
    }

function normalizeByteStableText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
}

    const buildOutput = (): string => {
      const blocks: string[] = [...baseParts];
      for (const section of SOUL_SECTIONS) {
        const lines = bySection.get(section);
        if (!lines || lines.length === 0) continue;
        blocks.push(`### ${SOUL_SECTION_META[section].title}\n${lines.join("\n")}`);
      }
      return normalizeByteStableText(blocks.join("\n\n"));
    };

    for (const rule of candidates) {
      const compactLine = `- **When:** ${rule.appliesWhen} → **Judgment:** ${rule.judgment} → **Action:** ${rule.action}${rule.exceptions ? ` (Unless: ${rule.exceptions})` : ""}`;
      const list = bySection.get(rule.section) ?? [];
      list.push(compactLine);
      bySection.set(rule.section, list);

      const candidateText = buildOutput();
      if (estimateTokens(candidateText) <= maxTokens) {
        includedRuleIds.push(rule.id);
      } else {
        list.pop();
        if (list.length === 0) bySection.delete(rule.section);
        droppedRuleIds.push(rule.id);
      }
    }

    const finalText = buildOutput();
    return {
      text: finalText,
      estimatedTokens: estimateTokens(finalText),
      includedRuleIds,
      droppedRuleIds,
      includedManualNotes,
    };
  }
}
