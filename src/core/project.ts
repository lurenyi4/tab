/**
 * Canonical project identity derivation and objective read-only git workspace
 * state collection.
 *
 * - Normalizes symlinks (`realpathSync`), `.claude/worktrees/<name>` trees,
 *   and standard git linked worktrees (`.git` pointer files) back to their
 *   canonical repository root so cross-agent and multi-worktree sessions share
 *   one stable `projectKey`.
 * - Collects strictly factual workspace signals via `execFileSync("git", ...)`
 *   with zero shell interpolation and zero AI summarization.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactSecrets, sha256 } from "./security.ts";
import type { ObjectiveProjectState } from "./types.ts";

export interface ProjectIdentity {
  /** Stable 16-char hex digest of canonical `projectRoot`. */
  projectKey: string;
  /** Canonical realpath of repository root (or normalized `cwd` when non-git). */
  projectRoot: string;
  /** Human-readable display label for CLI output. */
  projectDisplay: string;
  /** True when `cwd` resided inside a git linked worktree or `.claude/worktrees/*`. */
  isWorktree: boolean;
  /** Canonicalized working directory passed in. */
  cwd: string;
}

export interface CollectProjectStateOptions {
  /** Per-git-command timeout in milliseconds (default 2000). */
  timeoutMs?: number;
  /** Max file paths returned per status bucket (default 20). */
  maxFilesPerGroup?: number;
  /** Max recent commits returned (default 5). */
  maxRecentCommits?: number;
}

function safeRealpath(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function findNearestExistingDir(targetPath: string): string | null {
  let current = resolve(targetPath);
  while (true) {
    if (existsSync(current)) {
      try {
        return statSync(current).isDirectory() ? current : dirname(current);
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Resolve a git worktree `.git` pointer file (`gitdir: /path/to/repo/.git/worktrees/<name>`)
 * back to the parent repository root.
 */
function resolveGitWorktreeRoot(dotGitFilePath: string): string | null {
  try {
    const content = readFileSync(dotGitFilePath, "utf8");
    const match = /^gitdir:\s*(.+)$/im.exec(content);
    if (!match?.[1]) return null;
    const rawGitDir = match[1].trim();
    const resolvedGitDir = isAbsolute(rawGitDir)
      ? safeRealpath(rawGitDir)
      : safeRealpath(resolve(dirname(dotGitFilePath), rawGitDir));

    // Standard git linked worktree layout: <repo>/.git/worktrees/<worktree-name>
    // Also check `commondir` file inside the worktree gitdir (authoritative in git).
    const commonDirFile = join(resolvedGitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const commonRel = readFileSync(commonDirFile, "utf8").trim();
      if (commonRel) {
        const commonGitDir = isAbsolute(commonRel)
          ? safeRealpath(commonRel)
          : safeRealpath(resolve(resolvedGitDir, commonRel));
        if (basename(commonGitDir) === ".git") {
          return dirname(commonGitDir);
        }
        return commonGitDir;
      }
    }

    const parts = resolvedGitDir.split(sep);
    const wtIdx = parts.lastIndexOf("worktrees");
    if (wtIdx >= 2 && parts[wtIdx - 1] === ".git") {
      return parts.slice(0, wtIdx - 1).join(sep) || sep;
    }
  } catch {
    return null;
  }
  return null;
}

function formatProjectDisplay(projectRoot: string): string {
  const home = safeRealpath(homedir());
  const rel = relative(home, projectRoot);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    const normalized = rel.split(sep).join("/");
    for (const prefix of ["Desktop/proj/", "Desktop/personal/", "Desktop/", "Documents/"]) {
      if (normalized.startsWith(prefix)) {
        return normalized.slice(prefix.length) || basename(projectRoot);
      }
    }
    return normalized;
  }
  return basename(projectRoot) || projectRoot;
}

/**
 * Derive a stable cross-agent project identity from any working directory.
 *
 * Handles:
 * - Symlinks (`realpathSync`)
 * - `.claude/worktrees/<name>` directories (folded back to parent repo)
 * - Git linked worktrees where `.git` is a pointer file (resolved via `commondir` / `worktrees/`)
 * - Nested subdirectories inside a git repository (walks upward to `.git`)
 * - Non-git directories (uses canonicalized directory path)
 */
export function deriveProjectIdentity(cwd: string): ProjectIdentity {
  const canonicalCwd = safeRealpath(cwd);
  let isWorktree = false;

  // 1. Detect `.claude/worktrees/<name>` path convention
  const segments = canonicalCwd.split(sep);
  const claudeIdx = segments.indexOf(".claude");
  if (claudeIdx >= 1 && segments[claudeIdx + 1] === "worktrees") {
    const parentRoot = safeRealpath(segments.slice(0, claudeIdx).join(sep) || sep);
    isWorktree = true;
    return {
      projectKey: sha256(parentRoot).slice(0, 16),
      projectRoot: parentRoot,
      projectDisplay: formatProjectDisplay(parentRoot),
      isWorktree,
      cwd: canonicalCwd,
    };
  }

  // 2. Walk upward looking for `.git` directory or worktree `.git` file
  const startDir = findNearestExistingDir(canonicalCwd);
  let projectRoot = canonicalCwd;

  if (startDir) {
    let current = startDir;
    while (true) {
      const dotGit = join(current, ".git");
      if (existsSync(dotGit)) {
        try {
          const stat = statSync(dotGit);
          if (stat.isDirectory()) {
            projectRoot = safeRealpath(current);
          } else if (stat.isFile()) {
            const linkedRoot = resolveGitWorktreeRoot(dotGit);
            if (linkedRoot) {
              projectRoot = linkedRoot;
              isWorktree = true;
            } else {
              projectRoot = safeRealpath(current);
            }
          }
        } catch {
          projectRoot = safeRealpath(current);
        }
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return {
    projectKey: sha256(projectRoot).slice(0, 16),
    projectRoot,
    projectDisplay: formatProjectDisplay(projectRoot),
    isWorktree,
    cwd: canonicalCwd,
  };
}

function runGit(cwd: string, args: string[], timeoutMs: number): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      timeout: timeoutMs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/**
 * Collect purely factual, deterministic git/workspace state without invoking
 * any shell or LLM. Gracefully returns a non-git snapshot if `cwd` is not a
 * git repo, `git` is unavailable, or commands time out.
 */
export function collectObjectiveProjectState(
  cwd: string,
  options: CollectProjectStateOptions = {},
): ObjectiveProjectState {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const maxFilesPerGroup = options.maxFilesPerGroup ?? 20;
  const maxRecentCommits = options.maxRecentCommits ?? 5;
  const identity = deriveProjectIdentity(cwd);
  const collectedAt = new Date().toISOString();

  const emptyState: ObjectiveProjectState = {
    cwd: identity.cwd,
    projectKey: identity.projectKey,
    projectRoot: identity.projectRoot,
    isGitRepo: false,
    branch: null,
    headCommitHash: null,
    headCommitSubject: null,
    recentCommits: [],
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    stagedFiles: [],
    unstagedFiles: [],
    untrackedFiles: [],
    filesTruncated: false,
    collectedAt,
  };

  if (!existsSync(identity.cwd)) {
    return emptyState;
  }

  const insideWorkTree = runGit(
    identity.cwd,
    ["rev-parse", "--is-inside-work-tree"],
    timeoutMs,
  );
  if (insideWorkTree?.trim() !== "true") {
    return emptyState;
  }

  // Branch name (handles detached HEAD & unborn initial branch cleanly)
  let branch = runGit(identity.cwd, ["symbolic-ref", "--short", "HEAD"], timeoutMs)?.trim() ?? null;
  if (!branch) {
    const abbrev = runGit(identity.cwd, ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs)?.trim();
    branch = abbrev && abbrev !== "HEAD" ? abbrev : "(detached HEAD)";
  }

  // Recent commits (null on unborn repo with zero commits)
  const logRaw = runGit(
    identity.cwd,
    ["log", `-n`, String(Math.max(1, maxRecentCommits)), "--format=%h%x00%s"],
    timeoutMs,
  );
  const recentCommits: Array<{ hash: string; subject: string }> = [];
  if (logRaw) {
    for (const line of logRaw.split(/\r?\n/)) {
      if (!line) continue;
      const sepIdx = line.indexOf("\0");
      if (sepIdx <= 0) continue;
      recentCommits.push({
        hash: line.slice(0, sepIdx),
        subject: line.slice(sepIdx + 1),
      });
    }
  }

  const head = recentCommits[0] ?? null;

  const worktreeRootRaw = runGit(
    identity.cwd,
    ["rev-parse", "--show-toplevel"],
    timeoutMs,
  )?.trim();
  const worktreeRoot = worktreeRootRaw ? safeRealpath(worktreeRootRaw) : identity.cwd;

  // Status porcelain v1 (NUL-delimited with quotepath disabled so non-ASCII & spaced paths are exact)
  const statusRaw = runGit(
    identity.cwd,
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    timeoutMs,
  );
  const stagedAll: string[] = [];
  const unstagedAll: string[] = [];
  const untrackedAll: string[] = [];

  if (statusRaw) {
    const entries = statusRaw.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] ?? "";
      if (entry.length < 4) continue;
      const indexCode = entry[0] ?? " ";
      const workTreeCode = entry[1] ?? " ";
      const filePath = entry.slice(3);
      if (!filePath) continue;
      if (
        indexCode === "R" ||
        indexCode === "C" ||
        workTreeCode === "R" ||
        workTreeCode === "C"
      ) {
        i++; // Skip the original path token emitted by `-z` for renames/copies.
      }

      if (indexCode === "?" && workTreeCode === "?") {
        untrackedAll.push(filePath);
      } else {
        if (indexCode !== " " && indexCode !== "?") {
          stagedAll.push(filePath);
        }
        if (workTreeCode !== " " && workTreeCode !== "?") {
          unstagedAll.push(filePath);
        }
      }
    }
  }

  const filesTruncated =
    stagedAll.length > maxFilesPerGroup ||
    unstagedAll.length > maxFilesPerGroup ||
    untrackedAll.length > maxFilesPerGroup;

  // Compute redacted worktree content digest (staged diff + unstaged diff + untracked file content digests)
  // so repeated in-place edits to the same file register as real progress in V2 circuit breakers.
  const digestParts: string[] = [];
  const stagedDiff = runGit(identity.cwd, ["diff", "--cached", "--no-ext-diff", "--no-textconv"], timeoutMs);
  if (stagedDiff !== null) {
    digestParts.push(`staged:${sha256(redactSecrets(stagedDiff))}`);
  }
  const unstagedDiff = runGit(identity.cwd, ["diff", "--no-ext-diff", "--no-textconv"], timeoutMs);
  if (unstagedDiff !== null) {
    digestParts.push(`unstaged:${sha256(redactSecrets(unstagedDiff))}`);
  }
  const untrackedSorted = [...untrackedAll].sort().slice(0, maxFilesPerGroup);
  for (const relPath of untrackedSorted) {
    const fullPath = join(worktreeRoot, relPath);
    try {
      const st = statSync(fullPath);
      if (st.isFile()) {
        if (st.size <= 64 * 1024) {
          const content = readFileSync(fullPath, "utf8");
          digestParts.push(`untracked:${relPath}:${sha256(redactSecrets(content))}`);
        } else {
          digestParts.push(`untracked:${relPath}:size=${st.size}:mtime=${Math.floor(st.mtimeMs)}`);
        }
      }
    } catch {
      digestParts.push(`untracked:${relPath}:unreadable`);
    }
  }
  const worktreeContentHash = digestParts.length > 0 ? sha256(digestParts.join("\n")) : null;

  return {
    cwd: identity.cwd,
    projectKey: identity.projectKey,
    projectRoot: identity.projectRoot,
    isGitRepo: true,
    branch,
    headCommitHash: head?.hash ?? null,
    headCommitSubject: head?.subject ?? null,
    recentCommits,
    stagedCount: stagedAll.length,
    unstagedCount: unstagedAll.length,
    untrackedCount: untrackedAll.length,
    stagedFiles: stagedAll.slice(0, maxFilesPerGroup),
    unstagedFiles: unstagedAll.slice(0, maxFilesPerGroup),
    untrackedFiles: untrackedAll.slice(0, maxFilesPerGroup),
    filesTruncated,
    worktreeContentHash,
    collectedAt,
  };
}
