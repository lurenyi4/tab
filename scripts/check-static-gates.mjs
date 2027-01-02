#!/usr/bin/env node
/**
 * Deterministic L1/L2 Static Gate Checker (`npm run lint:static`).
 *
 * Enforces:
 * 1. New source file size limit (`<= 500` LOC for newly added non-test source files).
 * 2. TypeScript scanner/AST-backed comment/string-preserving multiline checks banning:
 *    - `fetch(..., { redirect: <error> })`
 *    - Unvalidated `response.json()` type casts (including `as unknown as`)
 *    - Raw `ctx.<payload>` pass-throughs
 *    Diagnostics are formatted as: `[banned] ... | [replacement] ... | [example path] ...`
 * 3. Newly added non-test runtime modules under `src/` must be imported by at least
 *    one non-test runtime file under `src/`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const MAX_NEW_SOURCE_LOC = 500;
const SOURCE_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".tab", "coverage"]);
const ROOT_ENTRYPOINTS = new Set([
  "src/index.ts",
  "src/cli/index.ts",
  "src/adapters/pi/extension.ts",
]);
const BANNED_REDIRECT_DESC = `fetch(..., { redirect${": "}${"\"error\""} })`;
const BANNED_CTX_PAYLOAD_DESC = ["ctx", "payload"].join(".");

function toPosix(p) {
  return p.split(sep).join("/");
}

/**
 * Strip JS/TS comments using TypeScript's real AST + scanner while preserving
 * line breaks and optionally replacing string/template-text/regex bodies with
 * spaces (preserving quotes, `${...}` interpolations, and newlines).
 */
export function stripCommentsAndStrings(source, options = {}) {
  const preserveStrings = options.preserveStrings === true;
  const chars = source.split("");
  const blankRange = (start, end) => {
    const lo = Math.max(0, start);
    const hi = Math.min(chars.length, end);
    for (let i = lo; i < hi; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") {
        chars[i] = " ";
      }
    }
  };

  const sourceFile = ts.createSourceFile(
    "source.ts",
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );

  const visitedTrivia = new Set();
  const stripCommentsInRange = (start, end) => {
    if (end <= start) return;
    const key = `${start}:${end}`;
    if (visitedTrivia.has(key)) return;
    visitedTrivia.add(key);

    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      ts.LanguageVariant.Standard,
      source.slice(start, end),
    );
    while (true) {
      const token = scanner.scan();
      if (token === ts.SyntaxKind.EndOfFileToken) break;
      if (
        token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        blankRange(start + scanner.getTokenPos(), start + scanner.getTextPos());
      }
    }
  };

  const visit = (node) => {
    const nodeStart = node.getStart(sourceFile);
    stripCommentsInRange(node.pos, nodeStart);

    if (!preserveStrings) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        blankRange(nodeStart + 1, node.end - 1);
      } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
        blankRange(nodeStart + 1, node.end - 2);
      } else if (ts.isTemplateTail(node)) {
        blankRange(nodeStart + 1, node.end - 1);
      } else if (ts.isRegularExpressionLiteral(node)) {
        blankRange(nodeStart + 1, node.end - 1);
      }
    }

    ts.forEachChild(node, visit);

    // Capture comments inside empty blocks/braces or after the last child before a closing token.
    const children = node.getChildren(sourceFile);
    for (const child of children) {
      const childStart = child.getStart(sourceFile);
      stripCommentsInRange(child.pos, childStart);
    }
  };

  visit(sourceFile);
  stripCommentsInRange(sourceFile.endOfFileToken.pos, sourceFile.endOfFileToken.end);

  return chars.join("");
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/**
 * Run L2 banned-pattern checks on a single source file's content.
 */
export function scanBannedPatterns(relPath, content) {
  const violations = [];
  const noCommentsKeepStrings = stripCommentsAndStrings(content, { preserveStrings: true });
  const noCommentsNoStrings = stripCommentsAndStrings(content, { preserveStrings: false });

  // 1. fetch(..., { redirect: <error> }) — multiline aware
  const fetchRedirectRe = /\bfetch\s*\([\s\S]{0,600}?\bredirect\s*:\s*["'`]error["'`]/g;
  for (const match of noCommentsKeepStrings.matchAll(fetchRedirectRe)) {
    const line = lineNumberAt(noCommentsKeepStrings, match.index ?? 0);
    violations.push({
      rule: "no-fetch-redirect-error",
      file: relPath,
      line,
      message:
        `[banned] ${BANNED_REDIRECT_DESC} at ${relPath}:${line} | ` +
        `[replacement] Use redirect: "manual" with explicit URL validation before following | ` +
        `[example path] src/core/redaction.ts`,
    });
  }

  // 2. Unvalidated response.json() type casts (including `as unknown as`) — multiline aware
  const jsonCastRe =
    /(?:\b(?:await\s+)?[A-Za-z_$][\w$.]*\.json\s*\(\s*\)\s*\)?\s+as\s+(?:unknown\s+as\s+)?[A-Za-z_$][\w$<>,.\s|&[\]?]*)/g;
  for (const match of noCommentsNoStrings.matchAll(jsonCastRe)) {
    const snippet = match[0];
    // Allow narrowing to `unknown` alone (e.g., `await res.json() as unknown`) without a second `as`
    if (/\bas\s+unknown\s*$/.test(snippet.trim()) && !/\bas\s+unknown\s+as\b/.test(snippet)) {
      continue;
    }
    const line = lineNumberAt(noCommentsNoStrings, match.index ?? 0);
    violations.push({
      rule: "no-unvalidated-response-json-cast",
      file: relPath,
      line,
      message:
        `[banned] Unvalidated response.json() type cast at ${relPath}:${line} | ` +
        `[replacement] Parse response.json() into 'unknown' and validate with an explicit runtime type guard | ` +
        `[example path] src/predictor/parser.ts`,
    });
  }

  // 3. Raw ctx.<payload> pass-throughs (not wrapped in redactJsonPayloadString / redactSecrets)
  const ctxPayloadRe = /\bctx\.payload\b/g;
  for (const match of noCommentsNoStrings.matchAll(ctxPayloadRe)) {
    const idx = match.index ?? 0;
    const prefix = noCommentsNoStrings.slice(Math.max(0, idx - 64), idx);
    if (/(?:redactJsonPayloadString|redactSecrets|sanitize[A-Za-z0-9_]*)\s*\(\s*$/.test(prefix)) {
      continue;
    }
    const line = lineNumberAt(noCommentsNoStrings, idx);
    violations.push({
      rule: "no-raw-ctx-payload-passthrough",
      file: relPath,
      line,
      message:
        `[banned] Raw ${BANNED_CTX_PAYLOAD_DESC} pass-through at ${relPath}:${line} | ` +
        `[replacement] Redact and validate payload via redactJsonPayloadString() or redactSecrets() before forwarding | ` +
        `[example path] src/cli/hook-handler.ts`,
    });
  }

  return violations;
}

function walkFiles(dirPath, repoRoot, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath)) {
    if (SKIP_DIRS.has(entry)) continue;
    const fullPath = resolve(dirPath, entry);
    let st;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(fullPath, repoRoot, out);
    } else if (SOURCE_EXTENSIONS.has(extname(entry))) {
      out.push(toPosix(relative(repoRoot, fullPath)));
    }
  }
  return out;
}

function isTestFile(relPath) {
  return (
    relPath.startsWith("test/") ||
    relPath.includes("/__tests__/") ||
    /\.test\.[cm]?[jt]s$/.test(relPath) ||
    /\.spec\.[cm]?[jt]s$/.test(relPath)
  );
}

function detectAddedFiles(repoRoot, baseRef) {
  const candidates = baseRef ? [baseRef] : ["origin/main", "main"];
  for (const ref of candidates) {
    try {
      const mergeBase = execFileSync("git", ["merge-base", ref, "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!mergeBase) continue;
      const committed = execFileSync(
        "git",
        ["diff", "--name-only", "--diff-filter=A", `${mergeBase}...HEAD`],
        { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      const untracked = execFileSync(
        "git",
        ["ls-files", "--others", "--exclude-standard"],
        { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      const staged = execFileSync(
        "git",
        ["diff", "--cached", "--name-only", "--diff-filter=A"],
        { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      const files = new Set();
      for (const chunk of [committed, untracked, staged]) {
        for (const line of chunk.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) files.add(toPosix(trimmed));
        }
      }
      return { baseRef: ref, mergeBase, addedFiles: [...files] };
    } catch {
      // Try next candidate
    }
  }
  return { baseRef: null, mergeBase: null, addedFiles: [] };
}

function collectRuntimeImportTargets(repoRoot, runtimeFiles) {
  const importedFiles = new Set();
  const importSpecRe =
    /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

  for (const relPath of runtimeFiles) {
    const absPath = resolve(repoRoot, relPath);
    let content;
    try {
      content = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    const stripped = stripCommentsAndStrings(content, { preserveStrings: true });
    const fileDir = dirname(relPath);
    for (const match of stripped.matchAll(importSpecRe)) {
      const spec = match[1] ?? match[2];
      if (!spec || !spec.startsWith(".")) continue;
      const joined = posix.normalize(posix.join(toPosix(fileDir), spec));
      const candidates = [
        joined,
        joined.replace(/\.js$/, ".ts"),
        `${joined}.ts`,
        `${joined}/index.ts`,
      ];
      for (const cand of candidates) {
        if (existsSync(resolve(repoRoot, cand))) {
          importedFiles.add(cand);
          break;
        }
      }
    }
  }
  return importedFiles;
}

/**
 * Execute all L1/L2 static gates against a repository root.
 */
export function runStaticGates(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const srcFiles = walkFiles(resolve(repoRoot, "src"), repoRoot).filter((f) => !isTestFile(f));
  const scriptFiles = walkFiles(resolve(repoRoot, "scripts"), repoRoot).filter(
    (f) => !isTestFile(f) && f !== "scripts/check-static-gates.mjs",
  );
  const allRuntimeFiles = [...srcFiles, ...scriptFiles];

  const addedInfo = options.addedFiles
    ? { baseRef: "explicit", mergeBase: null, addedFiles: options.addedFiles.map(toPosix) }
    : detectAddedFiles(repoRoot, options.baseRef);

  const violations = [];

  // Gate 1: New source files <= 500 LOC
  const newSourceFiles = addedInfo.addedFiles.filter(
    (f) =>
      (f.startsWith("src/") || f.startsWith("scripts/")) &&
      SOURCE_EXTENSIONS.has(extname(f)) &&
      !isTestFile(f) &&
      existsSync(resolve(repoRoot, f)),
  );
  for (const relPath of newSourceFiles) {
    const content = readFileSync(resolve(repoRoot, relPath), "utf8");
    const lineCount = content === "" ? 0 : content.split(/\r?\n/).length;
    if (lineCount > MAX_NEW_SOURCE_LOC) {
      violations.push({
        rule: "max-new-source-loc",
        file: relPath,
        line: lineCount,
        message:
          `[banned] New source file ${relPath} has ${lineCount} LOC (limit: ${MAX_NEW_SOURCE_LOC}) | ` +
          `[replacement] Split cohesive responsibilities into focused modules <= ${MAX_NEW_SOURCE_LOC} LOC | ` +
          `[example path] src/governance/uncertainty.ts`,
      });
    }
  }

  // Gate 2: Banned patterns across all non-test runtime files
  for (const relPath of allRuntimeFiles) {
    const content = readFileSync(resolve(repoRoot, relPath), "utf8");
    violations.push(...scanBannedPatterns(relPath, content));
  }

  // Gate 3: Newly added non-test modules under src/ must be imported by at least one runtime file
  const newSrcModules = newSourceFiles.filter(
    (f) => f.startsWith("src/") && !ROOT_ENTRYPOINTS.has(f),
  );
  if (newSrcModules.length > 0) {
    const importedTargets = collectRuntimeImportTargets(repoRoot, allRuntimeFiles);
    for (const mod of newSrcModules) {
      if (!importedTargets.has(mod)) {
        violations.push({
          rule: "no-orphaned-runtime-module",
          file: mod,
          line: 1,
          message:
            `[banned] Newly added runtime module ${mod} is not imported by any non-test runtime file | ` +
            `[replacement] Wire ${mod} into the production runtime or remove dead code | ` +
            `[example path] src/index.ts`,
        });
      }
    }
  }

  return {
    passed: violations.length === 0,
    checkedFiles: allRuntimeFiles.length,
    newSourceFilesChecked: newSourceFiles.length,
    baseRef: addedInfo.baseRef,
    violations,
  };
}

function main() {
  const args = process.argv.slice(2);
  let baseRef;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--base" && args[i + 1]) {
      baseRef = args[++i];
    } else if (args[i] === "--json") {
      json = true;
    }
  }

  const report = runStaticGates({ baseRef });
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.passed) {
    process.stdout.write(
      `Static gates passed (${report.checkedFiles} runtime files, ${report.newSourceFilesChecked} new source files checked).\n`,
    );
  } else {
    process.stderr.write(`Static gates failed with ${report.violations.length} violation(s):\n`);
    for (const v of report.violations) {
      process.stderr.write(`  - ${v.message}\n`);
    }
  }
  process.exit(report.passed ? 0 : 1);
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
