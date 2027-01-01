import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_JSONL_HEAD_CHUNK_BYTES,
  deriveProjectIdentity,
  scanJsonlHeadLines,
  scanJsonlTailRecords,
} from "../src/core/index.ts";
import {
  discoverClaudeTranscripts,
  snapshotClaudeSessionFingerprint,
} from "../src/adapters/claude/transcript.ts";
import {
  discoverPiTranscripts,
  parsePiTranscript,
} from "../src/adapters/pi/transcript.ts";
import { PiAdapter } from "../src/adapters/pi/index.ts";
import {
  snapshotAntigravitySessionFingerprint,
} from "../src/adapters/antigravity/transcript.ts";
import { discoverCodexTranscripts } from "../src/adapters/codex/transcript.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Bounded JSONL Head Discovery (Claude, Pi, Codex)", () => {
  it("discoverClaudeTranscripts: sorts by mtimeMs before peeking, stops at limit, handles limit: 0 and sibling collisions", async () => {
    const root = makeTempDir("tab-claude-disc-");
    const claudeDir = join(root, ".claude");
    const targetRepo = join(root, "work", "app");
    const siblingRepo = join(root, "work", "app-secret");
    mkdirSync(targetRepo, { recursive: true });
    mkdirSync(siblingRepo, { recursive: true });

    const projDirA = join(claudeDir, "projects", "-work-app");
    const projDirB = join(claudeDir, "projects", "-work-app-secret");
    mkdirSync(projDirA, { recursive: true });
    mkdirSync(projDirB, { recursive: true });

    const filler = "x".repeat(2048);
    const makeLargeTranscript = (cwd: string, linesCount = 1200): string => {
      const lines = [
        JSON.stringify({ type: "system", subtype: "init", version: "2.1.80" }),
        JSON.stringify({ type: "user", uuid: "u-1", cwd, message: { role: "user", content: "hello" } }),
      ];
      for (let i = 0; i < linesCount; i++) {
        lines.push(JSON.stringify({ type: "progress", idx: i, data: filler }));
      }
      return `${lines.join("\n")}\n`;
    };

    const olderMatch = join(projDirA, "sess-older.jsonl");
    const newerMatch = join(projDirA, "sess-newer.jsonl");
    const newestSibling = join(projDirB, "sess-sibling.jsonl");
    const noCwdFile = join(projDirA, "sess-nocwd.jsonl");

    writeFileSync(olderMatch, makeLargeTranscript(targetRepo, 600), "utf8");
    writeFileSync(newerMatch, makeLargeTranscript(targetRepo, 600), "utf8");
    writeFileSync(newestSibling, makeLargeTranscript(siblingRepo, 600), "utf8");
    writeFileSync(noCwdFile, `${JSON.stringify({ type: "system", note: "missing cwd" })}\n`, "utf8");

    const baseSec = 1_700_000_000;
    utimesSync(olderMatch, baseSec + 10, baseSec + 10);
    utimesSync(newerMatch, baseSec + 20, baseSec + 20);
    utimesSync(noCwdFile, baseSec + 30, baseSec + 30);
    utimesSync(newestSibling, baseSec + 40, baseSec + 40);

    // limit: 0 must return [] immediately
    const zeroRes = await discoverClaudeTranscripts({
      claudeConfigDir: claudeDir,
      projectRoot: targetRepo,
      limit: 0,
    });
    assert.deepEqual(zeroRes, []);

    // limit: 1 must return only newest matching file (skipping sibling & no-cwd)
    const oneRes = await discoverClaudeTranscripts({
      claudeConfigDir: claudeDir,
      projectRoot: targetRepo,
      limit: 1,
    });
    assert.deepEqual(oneRes, [newerMatch]);

    // limit: 10 returns both matching files sorted newest-first, never sibling
    const allRes = await discoverClaudeTranscripts({
      claudeConfigDir: claudeDir,
      projectRoot: targetRepo,
      limit: 10,
    });
    assert.deepEqual(allRes, [newerMatch, olderMatch]);
  });

  it("discoverClaudeTranscripts: finds cwd appearing past 64 KiB and handles multi-byte UTF-8 split across 64 KiB boundary", async () => {
    const root = makeTempDir("tab-claude-utf8-");
    const claudeDir = join(root, ".claude");
    const targetRepo = join(root, "repo-utf8");
    mkdirSync(targetRepo, { recursive: true });
    const projDir = join(claudeDir, "projects", "-repo-utf8");
    mkdirSync(projDir, { recursive: true });

    // Construct metadata lines totaling just under 64 KiB so a 4-byte emoji 🚀
    // inside a metadata line lands right across byte 65536, followed by cwd past 64 KiB.
    const metaLine = `${JSON.stringify({ type: "system", pad: "a".repeat(1000) })}\n`;
    const metaBytes = Buffer.byteLength(metaLine, "utf8");
    const repeatCount = Math.floor((DEFAULT_JSONL_HEAD_CHUNK_BYTES - 120) / metaBytes);
    const prefix = metaLine.repeat(repeatCount);
    const remainingToBoundary = DEFAULT_JSONL_HEAD_CHUNK_BYTES - Buffer.byteLength(prefix, "utf8");
    const boundaryLine = `${JSON.stringify({
      type: "system",
      pad: "b".repeat(Math.max(0, remainingToBoundary - 32)),
      utf8: "🚀中文🎉",
    })}\n`;
    const cwdLine = `${JSON.stringify({
      type: "user",
      uuid: "u-late-cwd",
      cwd: targetRepo,
      message: { role: "user", content: "hi" },
    })}\n`;

    const filePath = join(projDir, "late-cwd-utf8.jsonl");
    writeFileSync(filePath, prefix + boundaryLine + cwdLine, "utf8");
    assert.ok(statSync(filePath).size > DEFAULT_JSONL_HEAD_CHUNK_BYTES);

    const found = await discoverClaudeTranscripts({
      claudeConfigDir: claudeDir,
      projectRoot: targetRepo,
      limit: 5,
    });
    assert.deepEqual(found, [filePath]);
  });

  it("discoverPiTranscripts & discoverCodexTranscripts: handle limit: 0, multi-MB files, >64 KiB line 1, and UTF-8 split across 64 KiB", async () => {
    const root = makeTempDir("tab-pi-codex-disc-");
    const targetRepo = join(root, "proj-a");
    const siblingRepo = join(root, "proj-a-2");
    mkdirSync(targetRepo, { recursive: true });
    mkdirSync(siblingRepo, { recursive: true });

    // --- Pi ---
    const piSessionsDir = join(root, "pi-sessions", "--proj--");
    mkdirSync(piSessionsDir, { recursive: true });
    const piLargeHeader = join(piSessionsDir, "2026-01-01_large-header.jsonl");
    const piSibling = join(piSessionsDir, "2026-01-01_sibling.jsonl");

    // Line 1 > 64 KiB with multi-byte UTF-8 straddling byte 65536
    const piHeaderObj = {
      type: "session",
      version: 3,
      id: "pi-big-hdr",
      cwd: targetRepo,
      meta: `${"x".repeat(DEFAULT_JSONL_HEAD_CHUNK_BYTES - 80)}🚀中文🎉${"y".repeat(2000)}`,
    };
    const piBody = `${JSON.stringify({ type: "message", id: "m-1", message: { role: "user", content: "a".repeat(200_000) } })}\n`;
    writeFileSync(piLargeHeader, `${JSON.stringify(piHeaderObj)}\n${piBody.repeat(5)}`, "utf8");
    writeFileSync(
      piSibling,
      `${JSON.stringify({ type: "session", version: 3, id: "pi-sib", cwd: siblingRepo })}\n`,
      "utf8",
    );

    assert.deepEqual(
      await discoverPiTranscripts({ sessionsDir: join(root, "pi-sessions"), projectRoot: targetRepo, limit: 0 }),
      [],
    );
    assert.deepEqual(
      await discoverPiTranscripts({ sessionsDir: join(root, "pi-sessions"), projectRoot: targetRepo, limit: 5 }),
      [piLargeHeader],
    );

    // --- Codex ---
    const codexHome = join(root, "codex-home");
    const codexDayDir = join(codexHome, "sessions", "2026", "01", "01");
    mkdirSync(codexDayDir, { recursive: true });
    const codexLargeHeader = join(codexDayDir, "rollout-2026-01-01T00-00-00-t1.jsonl");
    const codexHeaderObj = {
      type: "session_meta",
      payload: {
        id: "t1",
        cwd: targetRepo,
        note: `${"z".repeat(DEFAULT_JSONL_HEAD_CHUNK_BYTES - 80)}🚀中文🎉${"w".repeat(2000)}`,
      },
    };
    writeFileSync(codexLargeHeader, `${JSON.stringify(codexHeaderObj)}\n`, "utf8");

    assert.deepEqual(
      await discoverCodexTranscripts({ codexHome, projectRoot: targetRepo, limit: 0 }),
      [],
    );
    assert.deepEqual(
      await discoverCodexTranscripts({ codexHome, projectRoot: targetRepo, limit: 5 }),
      [codexLargeHeader],
    );
  });

  it("scanJsonlHeadLines: handles missing files, empty files, and single line without trailing newline", async () => {
    const root = makeTempDir("tab-head-edge-");
    const missing = join(root, "nope.jsonl");
    assert.equal(await scanJsonlHeadLines(missing, () => true), false);

    const empty = join(root, "empty.jsonl");
    writeFileSync(empty, "", "utf8");
    assert.equal(await scanJsonlHeadLines(empty, () => true), false);

    const noNl = join(root, "nonl.jsonl");
    writeFileSync(noNl, JSON.stringify({ cwd: "/tmp/no-newline" }), "utf8");
    let seen = "";
    const matched = await scanJsonlHeadLines(noNl, (line) => {
      seen = line;
      return true;
    });
    assert.equal(matched, true);
    assert.equal(JSON.parse(seen).cwd, "/tmp/no-newline");
  });
});

describe("Bounded O(1) JSONL Tail-Slice Session Fingerprinting", () => {
  it("Claude: matches exact format on <64 KiB, >64 KiB multi-MB, UTF-8 split at tail boundary, malformed tail, and oversized >64 KiB trailing record", async () => {
    const root = makeTempDir("tab-claude-tail-");

    // 1. Small (< 64 KiB)
    const smallPath = join(root, "small.jsonl");
    writeFileSync(
      smallPath,
      [
        JSON.stringify({ type: "user", uuid: "u-1", promptId: "p-1", message: { role: "user", content: "hi" } }),
        JSON.stringify({ type: "assistant", uuid: "u-2", message: { role: "assistant", content: "ok" } }),
        "",
        "{corrupt-trailing-line",
      ].join("\n"),
      "utf8",
    );
    const smallStat = statSync(smallPath);
    assert.equal(
      await snapshotClaudeSessionFingerprint(smallPath),
      `claude:${smallStat.size}:${Math.trunc(smallStat.mtimeMs)}:u-2:p-1`,
    );

    // 2. Large (> 64 KiB) with multi-byte UTF-8 split right at the 64 KiB tail slice offset
    const largePath = join(root, "large-utf8.jsonl");
    const utf8Line = `${JSON.stringify({ type: "progress", text: "🚀中文🎉".repeat(60) })}\n`;
    const tailRecords = [
      JSON.stringify({ type: "user", uuid: "u-tail-1", promptId: "p-tail-1" }),
      JSON.stringify({ type: "assistant", uuid: "u-tail-2" }),
      "   ",
      "{bad json",
    ].join("\n") + "\n";
    writeFileSync(largePath, utf8Line.repeat(200) + tailRecords, "utf8");
    const largeStat = statSync(largePath);
    assert.ok(largeStat.size > 100 * 1024);
    assert.equal(
      await snapshotClaudeSessionFingerprint(largePath),
      `claude:${largeStat.size}:${Math.trunc(largeStat.mtimeMs)}:u-tail-2:p-tail-1`,
    );

    // 3. Oversized trailing record (> 64 KiB) triggers window expansion (64 KiB -> 256 KiB)
    const oversizedPath = join(root, "oversized-tail.jsonl");
    const bigTailRecord = JSON.stringify({
      type: "user",
      uuid: "u-huge",
      promptId: "p-huge",
      blob: "Q".repeat(95 * 1024),
    });
    writeFileSync(oversizedPath, `${utf8Line.repeat(100)}${bigTailRecord}\n`, "utf8");
    const oversizedStat = statSync(oversizedPath);
    assert.equal(
      await snapshotClaudeSessionFingerprint(oversizedPath),
      `claude:${oversizedStat.size}:${Math.trunc(oversizedStat.mtimeMs)}:u-huge:p-huge`,
    );

    // 4. Transcript without promptId stops in a single 64 KiB window once uuid is found
    const noPromptIdPath = join(root, "no-prompt-id.jsonl");
    const plainLine = `${JSON.stringify({ type: "progress", data: "m".repeat(1024) })}\n`;
    writeFileSync(
      noPromptIdPath,
      `${plainLine.repeat(300)}${JSON.stringify({ type: "assistant", uuid: "u-only" })}\n`,
      "utf8",
    );
    let seenUuid = "";
    const scanRes = await scanJsonlTailRecords(noPromptIdPath, {
      onWindowStart: () => {
        seenUuid = "";
      },
      onRecord: (rec) => {
        if (!seenUuid && typeof rec.uuid === "string") seenUuid = rec.uuid;
        return false;
      },
      isSatisfied: () => Boolean(seenUuid),
    });
    assert.ok(scanRes);
    assert.equal(scanRes.windowsAttempted, 1);
    assert.equal(seenUuid, "u-only");

    // 5. Missing and empty files
    assert.equal(await snapshotClaudeSessionFingerprint(join(root, "missing.jsonl")), null);
    const emptyPath = join(root, "empty.jsonl");
    writeFileSync(emptyPath, "", "utf8");
    const emptyStat = statSync(emptyPath);
    assert.equal(
      await snapshotClaudeSessionFingerprint(emptyPath),
      `claude:0:${Math.trunc(emptyStat.mtimeMs)}::`,
    );
  });

  it("Antigravity: preserves exact tr + stat-only db format across >64 KiB, oversized tail, and malformed lines", async () => {
    const root = makeTempDir("tab-agy-tail-");
    const dataDir = join(root, "agy-data");
    const sessionId = "conv-123";
    const logsDir = join(dataDir, "brain", sessionId, ".system_generated", "logs");
    const convsDir = join(dataDir, "conversations");
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(convsDir, { recursive: true });

    const trPath = join(logsDir, "transcript.jsonl");
    const dbPath = join(convsDir, `${sessionId}.db`);
    // Arbitrary binary bytes in .db — must remain stat-only, never parsed
    writeFileSync(dbPath, Buffer.from([0x00, 0xff, 0x0a, 0x13, 0x37]));

    const filler = `${JSON.stringify({ type: "GENERIC", step_index: 1, payload: "🚀".repeat(500) })}\n`;
    const bigFinal = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 42,
      text: "Z".repeat(80 * 1024),
    });
    writeFileSync(trPath, `${filler.repeat(60)}${bigFinal}\n\n{not-json}\n`, "utf8");

    const trStat = statSync(trPath);
    const dbStat = statSync(dbPath);
    const id = deriveProjectIdentity(root);

    const fp = await snapshotAntigravitySessionFingerprint(
      {
        agent: "antigravity",
        sessionId,
        cwd: root,
        projectRoot: id.projectRoot,
        projectKey: id.projectKey,
        transcriptPath: trPath,
      },
      dataDir,
    );
    assert.equal(
      fp,
      `agy:tr:${trStat.size}:${Math.trunc(trStat.mtimeMs)}:42|db:${dbStat.size}:${Math.trunc(dbStat.mtimeMs)}`,
    );
  });

  it("PiAdapter.snapshotSessionFingerprint: matches parsePiTranscript lastRecordId asynchronously across >64 KiB and oversized tail records", async () => {
    const root = makeTempDir("tab-pi-tail-");
    const trPath = join(root, "pi-session.jsonl");
    const id = deriveProjectIdentity(root);

    const lines: string[] = [
      JSON.stringify({ type: "session", version: 3, id: "sess-pi-1", cwd: root }),
    ];
    for (let i = 1; i <= 120; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `node-${i}`,
          parentId: i === 1 ? null : `node-${i - 1}`,
          message: { role: "user", content: `🚀中文 ${"a".repeat(800)}` },
        }),
      );
    }
    // Oversized final entry (> 64 KiB) + trailing blank & malformed lines
    lines.push(
      JSON.stringify({
        type: "message",
        id: "node-final-oversized",
        parentId: "node-120",
        message: { role: "assistant", content: [{ type: "text", text: "B".repeat(90 * 1024) }] },
      }),
    );
    lines.push("");
    lines.push("{broken-json");
    writeFileSync(trPath, `${lines.join("\n")}\n`, "utf8");

    const parsed = await parsePiTranscript(trPath, { maxTurns: 1 });
    assert.equal(parsed.lastRecordId, "node-final-oversized");

    const st = statSync(trPath);
    const adapter = new PiAdapter();
    const fp = await adapter.snapshotSessionFingerprint({
      agent: "pi",
      sessionId: "sess-pi-1",
      turnId: "leaf-turn-9",
      cwd: root,
      projectRoot: id.projectRoot,
      projectKey: id.projectKey,
      transcriptPath: trPath,
    });
    assert.equal(
      fp,
      `leaf:leaf-turn-9|size:${st.size}|mtime:${Math.trunc(st.mtimeMs)}|lastId:node-final-oversized`,
    );

    // Session header only (no non-session entries) -> omits lastId
    const headerOnlyPath = join(root, "header-only.jsonl");
    writeFileSync(
      headerOnlyPath,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-only", cwd: root })}\n`,
      "utf8",
    );
    const hdrStat = statSync(headerOnlyPath);
    const hdrFp = await adapter.snapshotSessionFingerprint({
      agent: "pi",
      sessionId: "sess-only",
      cwd: root,
      projectRoot: id.projectRoot,
      projectKey: id.projectKey,
      transcriptPath: headerOnlyPath,
    });
    assert.equal(hdrFp, `size:${hdrStat.size}|mtime:${Math.trunc(hdrStat.mtimeMs)}`);
  });
});
