/**
 * Governed Autonomy UX primitives:
 * 1. Impact & Evidence previews before/alongside state-mutating operations
 *    paired with explicit Governed Undo / rollback guidance.
 * 2. Explicit reviewable preference/rule confirmation items with
 *    "keep new / keep old" conflict resolution (no silent black-box overwrites).
 */

import type { HookInstallPlan } from "../adapters/types.ts";
import type {
  SoulMutationResult,
  SoulStore,
  StoredSoulRule,
} from "../soul/soul-store.ts";
import { getSoulStatusWord } from "./status-words.ts";

export interface ImpactItem {
  readonly agent?: string;
  readonly action: "create" | "update" | "remove" | "unchanged";
  readonly targetPath: string;
  readonly why: string;
}

export interface ImpactPreview {
  readonly operation: string;
  readonly riskLevel: "low" | "medium" | "high";
  readonly dryRun: boolean;
  readonly items: readonly ImpactItem[];
  readonly undoCommand: string;
  readonly undoExplanation: string;
}

export interface SoulRuleReviewItem {
  readonly ruleId: string;
  readonly section: string;
  readonly slot?: string;
  readonly kind: "new_rule" | "conflict_update" | "evidence_reinforcement";
  readonly existing?: {
    readonly id: string;
    readonly judgment: string;
    readonly action: string;
    readonly evidenceCount: number;
    readonly status: string;
  };
  readonly proposed: {
    readonly id: string;
    readonly judgment: string;
    readonly action: string;
    readonly evidenceCount: number;
    readonly status: string;
  };
  readonly evidenceSummary: string;
  readonly choices: readonly ["keep_new", "keep_old"];
  readonly resolveCommands: {
    readonly keepNew: string;
    readonly keepOld: string;
  };
}

export interface SoulConflictResolutionResult {
  readonly ruleId: string;
  readonly choice: "keep_new" | "keep_old";
  readonly applied: boolean;
  readonly summary: string;
  readonly undoCommand?: string;
  readonly mutation?: SoulMutationResult;
}

/**
 * Build a structured Impact & Evidence preview with Governed Undo guidance for
 * `tab install` / `tab uninstall`.
 */
export function buildInstallImpactPreview(options: {
  mode: "install" | "uninstall";
  target: string;
  scope: "user" | "project";
  dryRun: boolean;
  plans: readonly HookInstallPlan[];
}): ImpactPreview {
  const items: ImpactItem[] = [];
  for (const plan of options.plans) {
    for (const change of plan.changes) {
      items.push({
        agent: plan.agent,
        action: change.action,
        targetPath: change.filePath,
        why: change.description,
      });
    }
  }

  const hasWrite = items.some((item) => item.action !== "unchanged");
  const undoCommand =
    options.mode === "install"
      ? `tab uninstall ${options.target} --scope ${options.scope}`
      : `tab install ${options.target} --scope ${options.scope}`;
  const undoExplanation =
    options.mode === "install"
      ? "Removes only tab-owned hooks/statusline entries while leaving your other host settings untouched."
      : "Re-installs tab-owned hooks and statusline entries cleanly.";

  return {
    operation: `tab ${options.mode} ${options.target} --scope ${options.scope}`,
    riskLevel: hasWrite ? "medium" : "low",
    dryRun: options.dryRun,
    items,
    undoCommand,
    undoExplanation,
  };
}

/** Format a concise human-readable Impact & Evidence preview + Governed Undo block. */
export function formatImpactPreview(preview: ImpactPreview): string {
  const header = preview.dryRun
    ? `Impact & Evidence Preview (dry-run — no files written, risk: ${preview.riskLevel}):`
    : `Impact & Evidence Summary (risk: ${preview.riskLevel}):`;
  const lines: string[] = [header];
  if (preview.items.length === 0) {
    lines.push("  - No host files require changes.");
  } else {
    for (const item of preview.items) {
      const prefix = item.agent ? `[${item.agent}] ` : "";
      lines.push(`  - ${prefix}${item.action}: ${item.targetPath} — ${item.why}`);
    }
  }
  lines.push(`  Governed Undo: \`${preview.undoCommand}\` (${preview.undoExplanation})`);
  return lines.join("\n");
}

/** Return concise Governed Undo / emergency-stop guidance after V2 mutations. */
export function buildV2MutationUndoNote(
  action: "enable" | "disable" | "disarm" | "arm" | "resume",
  scope?: string,
): string {
  switch (action) {
    case "enable":
      return 'Governed Undo: run `tab v2 disable` to return to V1 clipboard-only mode, or `tab v2 disarm --scope "*"` for an immediate kill switch.';
    case "disable":
      return "Governed Undo: re-enable opt-in V2 anytime with `tab v2 enable --confirm`.";
    case "disarm":
      return `Governed Undo: clear this kill switch with \`tab v2 arm --scope "${scope ?? "*"}"\`.`;
    case "arm":
      return `Governed Undo: re-disarm anytime with \`tab v2 disarm --scope "${scope ?? "*"}"\`.`;
    case "resume":
      return 'Governed Undo: pause automation again anytime with `tab v2 disarm --scope "*"`.';
  }
}

/**
 * Compare proposed calibration rule updates against existing active `SOUL.md`
 * rules and produce explicit reviewable confirmation items (`keep_new` / `keep_old`).
 */
export function buildSoulReviewItems(
  existingRules: readonly StoredSoulRule[],
  proposedResults: readonly SoulMutationResult[],
): SoulRuleReviewItem[] {
  const activeExisting = existingRules.filter((r) => r.status !== "deprecated");
  const byId = new Map<string, StoredSoulRule>();
  const bySlot = new Map<string, StoredSoulRule>();
  for (const rule of activeExisting) {
    byId.set(rule.id, rule);
    if (rule.slot) bySlot.set(rule.slot, rule);
  }

  const items: SoulRuleReviewItem[] = [];
  for (const res of proposedResults) {
    const proposed = res.rule;
    if (!proposed) continue;

    const existing = byId.get(proposed.id) ?? (proposed.slot ? bySlot.get(proposed.slot) : undefined);
    let kind: SoulRuleReviewItem["kind"] = "new_rule";
    if (existing) {
      const textDiffers =
        existing.judgment.trim() !== proposed.judgment.trim() ||
        existing.action.trim() !== proposed.action.trim() ||
        existing.id !== proposed.id;
      kind = textDiffers ? "conflict_update" : "evidence_reinforcement";
    }

    items.push({
      ruleId: proposed.id,
      section: proposed.section,
      ...(proposed.slot ? { slot: proposed.slot } : {}),
      kind,
      ...(existing
        ? {
            existing: {
              id: existing.id,
              judgment: existing.judgment,
              action: existing.action,
              evidenceCount: existing.evidenceCount,
              status: getSoulStatusWord(existing.status).pill,
            },
          }
        : {}),
      proposed: {
        id: proposed.id,
        judgment: proposed.judgment,
        action: proposed.action,
        evidenceCount: proposed.evidenceCount,
        status: getSoulStatusWord(proposed.status).pill,
      },
      evidenceSummary: `${proposed.evidenceCount} distinct evidence observation(s) across ${proposed.projectKeys.length || 1} project(s)`,
      choices: ["keep_new", "keep_old"],
      resolveCommands: {
        keepNew: `tab soul resolve ${proposed.id} --choice keep-new`,
        keepOld: `tab soul resolve ${proposed.id} --choice keep-old`,
      },
    });
  }
  return items;
}

/** Format reviewable SOUL preference/conflict items for human inspection. */
export function formatSoulReviewItems(items: readonly SoulRuleReviewItem[]): string {
  if (items.length === 0) {
    return "No pending preference updates or rule conflicts to review.\n";
  }

  const lines: string[] = [
    `Pending SOUL Preference Review (${items.length} item${items.length === 1 ? "" : "s"}):`,
  ];
  for (const item of items) {
    const label =
      item.kind === "conflict_update"
        ? "CONFLICT — choose keep new or keep old"
        : item.kind === "evidence_reinforcement"
          ? "REINFORCEMENT — adds evidence to existing rule"
          : "NEW RULE CANDIDATE";
    lines.push(`- [${item.ruleId}] (${label})`);
    lines.push(`    Evidence: ${item.evidenceSummary}`);
    if (item.existing) {
      lines.push(`    Current:  ${item.existing.judgment} -> ${item.existing.action}`);
    }
    lines.push(`    Proposed: ${item.proposed.judgment} -> ${item.proposed.action}`);
    lines.push(`    Keep new: \`${item.resolveCommands.keepNew}\``);
    lines.push(`    Keep old: \`${item.resolveCommands.keepOld}\``);
  }
  lines.push("  Governed Undo: any applied rule change can be reversed with `tab soul undo`.");
  return `${lines.join("\n")}\n`;
}

/**
 * Explicitly resolve a reviewed SOUL rule candidate with `"keep_new"` or `"keep_old"`
 * instead of silent black-box overwrites.
 */
export function resolveSoulRuleChoice(options: {
  soulStore: SoulStore;
  proposedRule: StoredSoulRule;
  choice: "keep_new" | "keep_old";
  reason?: string;
}): SoulConflictResolutionResult {
  const { soulStore, proposedRule, choice, reason } = options;

  if (choice === "keep_old") {
    soulStore.declineCandidate(proposedRule.id, proposedRule.evidence, reason);
    return {
      ruleId: proposedRule.id,
      choice: "keep_old",
      applied: true,
      summary: `Kept existing SOUL preference unchanged; declined candidate "${proposedRule.id}"${reason ? ` (${reason})` : ""}.`,
    };
  }

  const mutation = soulStore.proposeOrApplyRule({
    id: proposedRule.id,
    section: proposedRule.section,
    slot: proposedRule.slot,
    appliesWhen: proposedRule.appliesWhen,
    judgment: proposedRule.judgment,
    action: proposedRule.action,
    exceptions: proposedRule.exceptions,
    confidence: proposedRule.confidence,
    status: "confirmed",
    evidence: proposedRule.evidence,
  });

  if (!mutation.applied) {
    return {
      ruleId: proposedRule.id,
      choice: "keep_new",
      applied: false,
      summary: `Could not apply candidate "${proposedRule.id}": ${(mutation.rejectionReasons ?? ["validation rejected"]).join(", ")}.`,
      mutation,
    };
  }

  soulStore.clearDeclinedCandidate(proposedRule.id);

  return {
    ruleId: proposedRule.id,
    choice: "keep_new",
    applied: true,
    summary: `Applied preference "${proposedRule.id}" (status: confirmed, revision #${mutation.revision ?? "?"}).`,
    undoCommand: "tab soul undo",
    mutation,
  };
}
