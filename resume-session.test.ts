import { describe, expect, test } from "bun:test";
import { join } from "path";
import { resumeAgentCommand, terminalResumeCommand, validSessionId } from "./resume-session";

describe("provider-specific session resume", () => {
  test("builds the locally verified CLI command for every supported provider", () => {
    expect(resumeAgentCommand("codex", "session-123")).toEqual(["codex", "resume", "session-123"]);
    expect(resumeAgentCommand("claude", "session-123")).toEqual(["claude", "--resume", "session-123"]);
    expect(resumeAgentCommand("grok", "session-123")).toEqual(["grok", "--resume", "session-123"]);
    expect(resumeAgentCommand("hermes", "session-123")).toEqual(["hermes", "--resume", "session-123"]);
    expect(resumeAgentCommand("opencode", "session-123")).toEqual(["opencode", "--session", "session-123"]);
    expect(resumeAgentCommand("pi", "01a079f4-d5cd-7401-b539-8d9e6d780c9f")).toEqual(["pi", "--session", "01a079f4-d5cd-7401-b539-8d9e6d780c9f"]);
    expect(resumeAgentCommand("omp", "01a1c1ca-d3cd-764c-95f5-d174eba5762e")).toEqual(["omp", "--resume", "01a1c1ca-d3cd-764c-95f5-d174eba5762e"]);
    expect(resumeAgentCommand("muse", "01a1c384-aaff-74a1-931b-0188aee342e0")).toEqual(["muse", "resume", "01a1c384-aaff-74a1-931b-0188aee342e0"]);
  });

  test("rejects unsupported providers and unsafe identifiers", () => {
    expect(validSessionId("../bad;command")).toBe(false);
    expect(resumeAgentCommand("gemini", "session-123")).toBeNull();
    expect(resumeAgentCommand("codex", "../bad;command")).toBeNull();
  });

  test("passes cwd and agent arguments without shell concatenation", () => {
    expect(terminalResumeCommand("opencode", "ses_12345678", "~/Work folder", "/home/tester")).toEqual([
      "uwsm-app", "--", "xdg-terminal-exec", "--dir=/home/tester/Work folder", "opencode", "--session", "ses_12345678",
    ]);
  });

  test("drops a relative or newline-bearing cwd instead of passing it through", () => {
    expect(terminalResumeCommand("opencode", "ses_12345678", "relative/path", "/home/tester")).toEqual([
      "uwsm-app", "--", "xdg-terminal-exec", "opencode", "--session", "ses_12345678",
    ]);
    expect(terminalResumeCommand("opencode", "ses_12345678", "/tmp/project\n--bad", "/home/tester")).toEqual([
      "uwsm-app", "--", "xdg-terminal-exec", "opencode", "--session", "ses_12345678",
    ]);
  });
});


import { resumeAgentCommand as _cmd } from "./resume-session";
describe("background attach", () => {
  test("claude-attach opens the running background session, not a copy", () => {
    expect(_cmd("claude-attach", "2f866b35-c6d5-4204-a546-7d13608ae3ce")).toEqual(["claude", "attach", "2f866b35-c6d5-4204-a546-7d13608ae3ce"]);
    expect(_cmd("claude-attach", "short")).toBeNull();
  });

  test("exits cleanly on ENOENT when terminal launcher is unavailable", () => {
    for (const args of [
      ["claude", "session-123", "/tmp"],
      ["daemon-attach", "no-mistakes", "/tmp"],
    ]) {
      const res = Bun.spawnSync([process.execPath, join(import.meta.dir, "resume-session.ts"), ...args], {
        env: { HOME: "/home/tester", PATH: "/nonexistent" }, stdout: "pipe", stderr: "pipe",
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("failed to launch terminal");
      expect(res.stderr.toString()).not.toContain("ENOENT");
    }
  });
});
