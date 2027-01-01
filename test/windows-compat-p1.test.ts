import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildWindowsCmdInvocation,
  isWindowsBatchFile,
  parseWindowsPathext,
  resolveCommandPath,
  resolveExplicitWindowsPath,
  resolveWindowsComSpec,
  selectWindowsExecutableFromWhereOutput,
  terminateProcessTreeCrossPlatform,
} from "../src/core/index.ts";
import { defaultClaudeCommandRunner } from "../src/adapters/claude/index.ts";
import { CodexAdapter, hasCodexControlSocket, isWindowsNamedPipePath } from "../src/adapters/codex/index.ts";
import { PiAdapter } from "../src/adapters/pi/index.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import { TabOrchestrator } from "../src/predictor/orchestrator.ts";
import { TabDatabase } from "../src/storage/db.ts";

describe("Windows compatibility P1 regressions", () => {
  describe("P1-1: defaultClaudeCommandRunner stdin EPIPE / early exit safety", () => {
    it("settles cleanly when piping >64KB stdin to a child that exits immediately without reading stdin", async () => {
      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown): void => {
        uncaught.push(err);
      };
      process.on("uncaughtException", onUncaught);

      try {
        const largePayload = "A".repeat(256 * 1024);
        const result = await defaultClaudeCommandRunner({
          binary: process.execPath,
          args: ["-e", "process.exit(1)"],
          stdin: largePayload,
          cwd: process.cwd(),
          env: process.env,
          timeoutMs: 5_000,
        });

        assert.equal(result.exitCode, 1);
        assert.equal(result.aborted, false);
        assert.equal(result.timedOut, false);
        assert.deepEqual(uncaught, []);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    });

    it("rejects cleanly with ENOENT (no unhandled stdin error) when binary does not exist", async () => {
      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown): void => {
        uncaught.push(err);
      };
      process.on("uncaughtException", onUncaught);

      try {
        await assert.rejects(
          () =>
            defaultClaudeCommandRunner({
              binary: join(tmpdir(), "definitely-missing-claude-binary-p1-test"),
              args: ["-p"],
              stdin: "hello world",
              cwd: process.cwd(),
              env: process.env,
              timeoutMs: 5_000,
            }),
          (err: NodeJS.ErrnoException) => err.code === "ENOENT",
        );
        assert.deepEqual(uncaught, []);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    });
  });

  describe("P1-2: Windows command resolution skips extensionless POSIX shims and .ps1", () => {
    it("selects .cmd over extensionless POSIX npm shim and .ps1 from where.exe output", () => {
      const whereOut = [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.ps1",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
      ].join("\r\n");

      const selected = selectWindowsExecutableFromWhereOutput(whereOut, {
        PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1",
      });
      assert.equal(selected, "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd");
    });

    it("respects PATHEXT priority order within the same directory and PATH order across directories", () => {
      const sameDir = [
        "C:\\tools\\claude",
        "C:\\tools\\claude.cmd",
        "C:\\tools\\claude.exe",
      ].join("\r\n");
      assert.equal(
        selectWindowsExecutableFromWhereOutput(sameDir, { PATHEXT: ".COM;.EXE;.BAT;.CMD" }),
        "C:\\tools\\claude.exe",
      );

      const multiDir = [
        "C:\\first\\claude",
        "C:\\first\\claude.cmd",
        "C:\\second\\claude.exe",
      ].join("\r\n");
      assert.equal(
        selectWindowsExecutableFromWhereOutput(multiDir, { PATHEXT: ".COM;.EXE;.BAT;.CMD" }),
        "C:\\first\\claude.cmd",
      );
    });

    it("returns null when where.exe only yields extensionless shims or .ps1 scripts", () => {
      const whereOut = [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.ps1",
      ].join("\r\n");
      assert.equal(selectWindowsExecutableFromWhereOutput(whereOut, { PATHEXT: ".EXE;.CMD;.PS1" }), null);
    });

    it("probes PATHEXT directly for explicit extensionless paths with separators (even with dots in parent dirs)", () => {
      const existing = new Set([
        "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude",
        "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude.ps1",
        "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude.cmd",
      ]);

      const resolved = resolveExplicitWindowsPath(
        "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude",
        { PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1" },
        (p) => existing.has(p),
      );
      assert.equal(resolved, "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude.cmd");

      const viaResolveCommand = resolveCommandPath(
        "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude",
        { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        {
          platform: "win32",
          existsFn: (p) => existing.has(p),
          runLocate: () => {
            throw new Error("where.exe must not be called for explicit paths with separators");
          },
        },
      );
      assert.equal(viaResolveCommand, "C:\\Users\\first.last\\AppData\\Roaming\\npm\\claude.cmd");
    });

    it("respects env.ComSpec / env.COMSPEC and filters PATHEXT to spawnable Windows extensions", () => {
      assert.equal(
        resolveWindowsComSpec({ ComSpec: "D:\\Custom\\cmd.exe" }),
        "D:\\Custom\\cmd.exe",
      );
      assert.equal(
        resolveWindowsComSpec({ COMSPEC: "E:\\Alt\\cmd.exe" }),
        "E:\\Alt\\cmd.exe",
      );
      assert.deepEqual(
        parseWindowsPathext({ PATHEXT: ".PS1;.EXE;.VBS;.CMD;.BAT" }),
        [".exe", ".cmd", ".bat"],
      );
    });

    it("matches explicitly requested Windows executable extensions even when omitted from PATHEXT", () => {
      const resolved = resolveCommandPath(
        "npm.cmd",
        { PATHEXT: ".EXE" },
        {
          platform: "win32",
          runLocate: () =>
            [
              "",
              "C:\\Program Files\\nodejs\\npm",
              "C:\\Program Files\\nodejs\\npm.ps1",
              "C:\\Program Files\\nodejs\\npm.cmd",
            ].join("\r\n"),
        },
      );
      assert.equal(resolved, "C:\\Program Files\\nodejs\\npm.cmd");

      const preservedPathOrder = resolveCommandPath(
        "tool.bat",
        { PATHEXT: ".EXE" },
        {
          platform: "win32",
          runLocate: () =>
            [
              "C:\\first\\tool.bat",
              "C:\\second\\tool.exe",
            ].join("\r\n"),
        },
      );
      assert.equal(preservedPathOrder, "C:\\first\\tool.bat");

      const rejectsPs1 = resolveCommandPath(
        "tool.ps1",
        { PATHEXT: ".EXE" },
        {
          platform: "win32",
          runLocate: () => "C:\\tools\\tool.ps1\r\n",
        },
      );
      assert.equal(rejectsPs1, null);
    });
  });

  describe("P1-3: Cross-platform wrapper & adapter env forwarding", () => {
    it("builds safe cmd.exe /d /s /c invocation for .cmd/.bat shims", () => {
      assert.equal(isWindowsBatchFile("C:\\npm\\agy.cmd"), true);
      assert.equal(isWindowsBatchFile("C:\\npm\\agy.BAT"), true);
      assert.equal(isWindowsBatchFile("C:\\npm\\agy.exe"), false);

      const inv = buildWindowsCmdInvocation(
        "C:\\Program Files\\npm\\claude.cmd",
        ["--version", "say \"hi\" %PATH%"],
        { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      );
      assert.equal(inv.command, "C:\\Windows\\System32\\cmd.exe");
      assert.deepEqual(inv.args.slice(0, 3), ["/d", "/s", "/c"]);
      assert.ok(inv.args[3]!.startsWith('""C:\\Program Files\\npm\\claude.cmd"'));
      assert.ok(inv.args[3]!.includes("--version"));
      assert.ok(inv.args[3]!.includes("^%"));

      const bareSafe = buildWindowsCmdInvocation(
        "npm.cmd",
        ["pack", "--pack-destination", "C:\\tmp\\my dir"],
      );
      assert.deepEqual(bareSafe.args, [
        "/d",
        "/s",
        "/c",
        '"npm.cmd pack --pack-destination "C:\\tmp\\my dir""',
      ]);

      const fullPath = buildWindowsCmdInvocation(
        "C:\\Program Files\\nodejs\\npm.cmd",
        ["pack"],
      );
      assert.deepEqual(fullPath.args, [
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files\\nodejs\\npm.cmd" pack"',
      ]);

      const bareWithSpace = buildWindowsCmdInvocation(
        "my tool.cmd",
        ["arg"],
      );
      assert.deepEqual(bareWithSpace.args, [
        "/d",
        "/s",
        "/c",
        '""my tool.cmd" arg"',
      ]);
    });

    it("hardens scripts/verify-coldstart.mjs where-output filtering and bare batch quoting", () => {
      const scriptUrl = pathToFileURL(resolve("scripts/verify-coldstart.mjs")).href;
      const checkScript = `
        import assert from "node:assert/strict";
        import {
          selectWinBatchFromWhereOutput,
          buildWinBatchCommandLine,
        } from ${JSON.stringify(scriptUrl)};

        assert.equal(
          selectWinBatchFromWhereOutput("\\r\\nC:\\\\Program Files\\\\nodejs\\\\npm\\r\\nC:\\\\Program Files\\\\nodejs\\\\npm.cmd\\r\\n"),
          "C:\\\\Program Files\\\\nodejs\\\\npm.cmd",
        );
        assert.equal(
          selectWinBatchFromWhereOutput("C:\\\\Program Files\\\\nodejs\\\\npm\\r\\n"),
          null,
        );
        assert.equal(
          buildWinBatchCommandLine("npm.cmd", ["pack", "--pack-destination", "C:\\\\tmp\\\\my dir"]),
          'npm.cmd pack --pack-destination "C:\\\\tmp\\\\my dir"',
        );
        assert.equal(
          buildWinBatchCommandLine("C:\\\\Program Files\\\\nodejs\\\\npm.cmd", ["pack"]),
          '"C:\\\\Program Files\\\\nodejs\\\\npm.cmd" pack',
        );
        assert.equal(
          buildWinBatchCommandLine("my tool.cmd", ["arg"]),
          '"my tool.cmd" arg',
        );
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", checkScript], {
        encoding: "utf8",
      });
    });

    it("forwards options.env into CodexAdapter and PiAdapter default binary lookups", async () => {
      const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "tab-win-p1-env-")));
      try {
        const isWin = process.platform === "win32";
        const fakeCodex = join(tmp, isWin ? "codex.cmd" : "codex");
        const fakePi = join(tmp, isWin ? "pi.cmd" : "pi");
        if (isWin) {
          writeFileSync(fakeCodex, "@echo off\r\necho codex-cli 0.99.1\r\n", "utf8");
          writeFileSync(fakePi, "@echo off\r\necho pi 1.2.3\r\n", "utf8");
        } else {
          writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex-cli 0.99.1'\n", "utf8");
          writeFileSync(fakePi, "#!/bin/sh\necho 'pi 1.2.3'\n", "utf8");
          chmodSync(fakeCodex, 0o755);
          chmodSync(fakePi, 0o755);
        }

        const isolatedEnv: NodeJS.ProcessEnv = {};
        if (isWin) {
          let basePath = "";
          for (const [k, v] of Object.entries(process.env)) {
            if (k.toLowerCase() === "path") {
              if (v) basePath = v;
              continue;
            }
            isolatedEnv[k] = v;
          }
          isolatedEnv.PATH = basePath ? `${tmp};${basePath}` : tmp;
          isolatedEnv.USERPROFILE = tmp;
        } else {
          isolatedEnv.PATH = `${tmp}:/usr/bin:/bin`;
          isolatedEnv.HOME = tmp;
        }

        const codexAdapter = new CodexAdapter({ codexHome: join(tmp, ".codex"), env: isolatedEnv });
        const codexStatus = await codexAdapter.detect();
        assert.equal(codexStatus.binaryFound, true);
        assert.equal(
          codexStatus.binaryPath ? realpathSync.native(codexStatus.binaryPath).toLowerCase() : undefined,
          fakeCodex.toLowerCase(),
        );
        assert.equal(codexStatus.version, "codex-cli 0.99.1");

        const piAdapter = new PiAdapter({ piAgentDir: join(tmp, ".pi"), env: isolatedEnv });
        const piStatus = await piAdapter.detect();
        assert.equal(piStatus.binaryFound, true);
        assert.equal(
          piStatus.binaryPath ? realpathSync.native(piStatus.binaryPath).toLowerCase() : undefined,
          fakePi.toLowerCase(),
        );
        assert.equal(piStatus.version, "pi 1.2.3");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("P1-4: Windows process-tree termination via taskkill", () => {
    it("invokes taskkill /pid <pid> /t /f on win32 and falls back to fallbackKill on failure", () => {
      const taskkillCalls: Array<{ cmd: string; args: readonly string[] }> = [];
      let fallbackCalled = 0;

      terminateProcessTreeCrossPlatform(
        4242,
        "SIGTERM",
        () => {
          fallbackCalled++;
        },
        {
          platform: "win32",
          runTaskkill: (cmd, args) => {
            taskkillCalls.push({ cmd, args });
            return { status: 0, error: undefined };
          },
        },
      );

      assert.equal(taskkillCalls.length, 1);
      assert.equal(taskkillCalls[0]!.cmd, "taskkill");
      assert.deepEqual(taskkillCalls[0]!.args, ["/pid", "4242", "/t", "/f"]);
      assert.equal(fallbackCalled, 0);

      terminateProcessTreeCrossPlatform(
        4242,
        "SIGTERM",
        () => {
          fallbackCalled++;
        },
        {
          platform: "win32",
          runTaskkill: () => ({ status: 128, error: new Error("not found") }),
        },
      );
      assert.equal(fallbackCalled, 1);
    });
  });

  describe("P1-5: hasCodexControlSocket rejects regular files on Windows", () => {
    it("returns false for a regular file on disk even when evaluated under win32", () => {
      const tmp = mkdtempSync(join(tmpdir(), "tab-codex-sock-p1-"));
      try {
        const regularFile = join(tmp, "app-server-control.sock");
        writeFileSync(regularFile, "stale regular file", "utf8");

        assert.equal(hasCodexControlSocket(regularFile, "win32"), false);
        assert.equal(hasCodexControlSocket(regularFile), false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("recognizes only Windows named pipe paths (\\\\.\\pipe\\... and \\\\?\\pipe\\...)", () => {
      assert.equal(isWindowsNamedPipePath("\\\\.\\pipe\\codex-control"), true);
      assert.equal(isWindowsNamedPipePath("\\\\?\\PIPE\\codex-control"), true);
      assert.equal(isWindowsNamedPipePath("C:\\Users\\dev\\.codex\\app-server-control.sock"), false);
      assert.equal(isWindowsNamedPipePath("/tmp/codex.sock"), false);
      assert.equal(isWindowsNamedPipePath("\\\\server\\share\\pipe\\codex"), false);
    });
  });

  describe("TabOrchestrator env forwarding to default ClipboardManager (non-mock)", () => {
    it("forwards options.env into its default ClipboardManager", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "tab-orch-env-"));
      const db = new TabDatabase(join(tmp, "tab.db"));
      try {
        const registry = new AdapterRegistry();

        const sshOrchestrator = new TabOrchestrator({
          registry,
          db,
          env: {
            TAB_HOME: tmp,
            PATH: "",
            SSH_CONNECTION: "10.0.0.1 54321 10.0.0.2 22",
          },
        });
        const sshState = await sshOrchestrator.clipboard.captureClipboardState();
        assert.equal(sshState.isRemoteSsh, true);
        assert.equal(sshState.backend, "none");

        const localOrchestrator = new TabOrchestrator({
          registry,
          db,
          env: {
            TAB_HOME: tmp,
            PATH: "",
          },
        });
        const localState = await localOrchestrator.clipboard.captureClipboardState();
        assert.equal(localState.isRemoteSsh, false);
      } finally {
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
