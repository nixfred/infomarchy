import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { processStartMs, runClaudeStop, sameProcess, validJobId } from "./stop-session";

function makeFakeProc(pid: number, statLine: string, cmdline: string[], procStat = "cpu 0 0\nbtime 1700000000\n") {
  const root = mkdtempSync(join(tmpdir(), "infomarchy-proc-"));
  mkdirSync(join(root, String(pid)));
  writeFileSync(join(root, "stat"), procStat);
  writeFileSync(join(root, String(pid), "stat"), statLine);
  writeFileSync(join(root, String(pid), "cmdline"), cmdline.join("\0") + "\0");
  return root;
}

describe("stop-session guards", () => {
  test("job ids are the short Claude job id or a full session id, nothing else", () => {
    expect(validJobId("2f866b35")).toBe("2f866b35");
    expect(validJobId("2f866b35-c6d5-4204-a546-7d13608ae3ce")).toBe("2f866b35-c6d5-4204-a546-7d13608ae3ce");
    expect(validJobId("short")).toBe("");
    expect(validJobId("2f866b35; rm -rf /")).toBe("");
    expect(validJobId("")).toBe("");
  });

  test("a pid is only ended when its start time and argv still match the card", async () => {
    // A real child we own, with an agent-looking argv[0] via a symlinked copy of sleep.
    const dir = (await import("fs")).mkdtempSync((await import("path")).join((await import("os")).tmpdir(), "infomarchy-stop-"));
    const fs = await import("fs"); const path = await import("path");
    const fake = path.join(dir, "claude"); fs.copyFileSync("/bin/sleep", fake); fs.chmodSync(fake, 0o755);
    const proc = Bun.spawn([fake, "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await Bun.sleep(150);
      const start = processStartMs(proc.pid)!;
      expect(start).toBeGreaterThan(0);
      expect(sameProcess(proc.pid, start)).toBe(true);
      // Wrong start time (a reused pid) → refused. Nonsense pid → refused.
      expect(sameProcess(proc.pid, start - 60_000)).toBe(false);
      expect(sameProcess(999_999_999, start)).toBe(false);
      expect(sameProcess(1, start)).toBe(false);
    } finally {
      proc.kill(); await proc.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a non-agent process is refused even with a matching start time", async () => {
    const proc = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await Bun.sleep(150);
      const start = processStartMs(proc.pid)!;
      expect(sameProcess(proc.pid, start)).toBe(false);
    } finally { proc.kill(); await proc.exited; }
  });

  test("truncated /proc/<pid>/stat and missing or zero btime fail closed instead of producing NaN", () => {
    const validFields = "4242 (claude) S " + Array.from({ length: 18 }, () => "0").join(" ") + " 500 0 0\n";
    for (const [statLine, procStat] of [
      ["", "btime 1700000000\n"],
      ["4242 (claude", "btime 1700000000\n"],
      ["4242 (claude) S 1 2 3\n", "btime 1700000000\n"],
      ["4242 (claude) S " + Array.from({ length: 18 }, () => "0").join(" ") + " notanumber\n", "btime 1700000000\n"],
      [validFields, "cpu 0 0\n"],
      [validFields, "btime 0\n"],
      [validFields, "btime invalid\n"],
    ]) {
      const root = makeFakeProc(4242, statLine, ["/usr/bin/claude"], procStat);
      try {
        expect(processStartMs(4242, root)).toBeNull();
        expect(sameProcess(4242, 1700000005000, root)).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  test("rejects non-interpreters with agent paths in argv[1] and accepts every supported provider", () => {
    const statLine = "4242 (agent) S " + Array.from({ length: 18 }, () => "0").join(" ") + " 500 0 0\n";
    const expectedStart = (1700000000 + 500 / 100) * 1000;
    const accepted: string[][] = [
      ["/usr/bin/claude", "--resume", "abc"],
      ["/usr/bin/codex"],
      ["/home/tester/.local/share/mise/installs/opencode/opencode.exe"],
      ["/home/tester/.local/bin/omp"],
      ["/home/tester/.local/bin/muse"],
      ["/home/tester/.local/bin/cursor-agent", "fix it"],
      ["/usr/bin/kimi"],
      ["/home/tester/.local/bin/agy"],
      ["/usr/bin/python3", "-I", "-c", "from hermes_cli.main import main; main()"],
      ["/usr/bin/aider"],
      ["/usr/bin/copilot"],
      ["/usr/bin/node", "/opt/claude.js"],
    ];
    for (const argv of accepted) {
      const root = makeFakeProc(4242, statLine, argv);
      try {
        expect(sameProcess(4242, expectedStart, root), argv.join(" ")).toBe(true);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
    const rejected: string[][] = [
      ["/usr/bin/vim", "/home/tester/bin/claude"],
      ["/usr/bin/cat", "/tmp/codex"],
      ["/usr/bin/ollama", "serve"],
      ["/usr/bin/claude", "daemon", "run"],
      ["/usr/bin/python3", "-I", "-c", "from hermes_cli.main import main; main()", "gateway", "run"],
    ];
    for (const argv of rejected) {
      const root = makeFakeProc(4242, statLine, argv);
      try {
        expect(sameProcess(4242, expectedStart, root), argv.join(" ")).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  test("claude-stop handles missing binary cleanly and escalates SIGTERM to SIGKILL on timeout", async () => {
    expect(await runClaudeStop("2f866b35", 1000, "/nonexistent/claude-binary")).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "infomarchy-stop-kill-"));
    try {
      const stubborn = join(dir, "stubborn");
      writeFileSync(stubborn, '#!/bin/sh\ntrap "" TERM\nsleep 30\n');
      chmodSync(stubborn, 0o755);
      const started = performance.now();
      expect(await runClaudeStop("2f866b35", 50, stubborn, 100)).toBe(false);
      expect(performance.now() - started).toBeLessThan(2000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
