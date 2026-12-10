import { describe, expect, test } from "bun:test";
import { join } from "path";
import { normalizeProjectDirectory, projectTerminalCommand } from "./session-actions";

describe("live-session project actions", () => {
  test("opens a home-relative project without shell concatenation", () => {
    expect(projectTerminalCommand("~/Work folder", "/home/tester")).toEqual([
      "uwsm-app", "--", "xdg-terminal-exec", "--dir=/home/tester/Work folder",
    ]);
    expect(normalizeProjectDirectory("~/Work folder", "/home/tester/")).toBe("/home/tester/Work folder");
    expect(normalizeProjectDirectory("~", "/home/tester/")).toBe("/home/tester");
    expect(normalizeProjectDirectory("~/Work", "/")).toBe("/Work");
    expect(normalizeProjectDirectory("~", "/")).toBe("/");
  });

  test("keeps an absolute directory as one process argument", () => {
    expect(projectTerminalCommand("/tmp/a project", "/home/tester")).toEqual([
      "uwsm-app", "--", "xdg-terminal-exec", "--dir=/tmp/a project",
    ]);
  });

  test("rejects unavailable and malformed project directories", () => {
    expect(normalizeProjectDirectory("relative/path", "/home/tester")).toBeNull();
    expect(normalizeProjectDirectory("/tmp/project\n--bad", "/home/tester")).toBeNull();
    expect(projectTerminalCommand("", "/home/tester")).toBeNull();
    expect(normalizeProjectDirectory("~", "")).toBeNull();
    expect(normalizeProjectDirectory("~/etc", "")).toBeNull();
    expect(normalizeProjectDirectory("~/etc", "relative/home")).toBeNull();
  });

  test("exits cleanly on ENOENT when terminal launcher is unavailable", () => {
    const res = Bun.spawnSync([process.execPath, join(import.meta.dir, "session-actions.ts"), "/tmp"], {
      env: { HOME: "/home/tester", PATH: "/nonexistent" }, stdout: "pipe", stderr: "pipe",
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("failed to launch terminal");
    expect(res.stderr.toString()).not.toContain("ENOENT");
  });
});
