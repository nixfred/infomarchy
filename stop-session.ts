#!/usr/bin/env bun
// End a stale agent session from the desk. Two modes, both explicit clicks:
//   claude-stop <job-id>            graceful: `claude stop <id>` (conversation kept, resumable)
//   term <pid> <startedAtMs>        SIGTERM a provider process — only if the pid still
//                                   belongs to the process the card described (start
//                                   time must match, argv must be an agent binary).
// Never SIGKILL, never automatic, never a pid we did not verify.
import { readFileSync } from "fs";
import { providerOf } from "./collector";

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const START_TOLERANCE_MS = 2500;

export function validJobId(value: unknown): string {
  const id = String(value || "").trim();
  return JOB_ID.test(id) ? id : "";
}
export function processStartMs(pid: number, procRoot = "/proc"): number | null {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0 || stat[close + 1] !== " ") return null;
    const after = stat.slice(close + 2).split(" ");
    if (after.length <= 19 || !/^\d+$/.test(after[19])) return null;
    const ticks = Number(after[19]);
    const btimeMatch = readFileSync(`${procRoot}/stat`, "utf8").match(/^btime\s+(\d+)$/m);
    if (!btimeMatch) return null;
    const btime = Number(btimeMatch[1]);
    if (!Number.isFinite(ticks) || !Number.isFinite(btime) || btime <= 0) return null;
    const ms = (btime + ticks / 100) * 1000;
    return Number.isFinite(ms) ? ms : null;
  } catch { return null; }
}
export function processArgv(pid: number, procRoot = "/proc"): string[] {
  try { return readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); } catch { return []; }
}
// The card carries pid + startedAt. Both must still describe the same process.
export function sameProcess(pid: number, startedAtMs: number, procRoot = "/proc"): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || !Number.isFinite(startedAtMs)) return false;
  const start = processStartMs(pid, procRoot);
  if (start === null || !Number.isFinite(start) || !(Math.abs(start - startedAtMs) <= START_TOLERANCE_MS)) return false;
  const argv = processArgv(pid, procRoot);
  return providerOf(argv) !== null;
}

export async function runClaudeStop(id: string, timeoutMs = 15_000, binary = "claude", killGraceMs = 500): Promise<boolean> {
  const valid = validJobId(id);
  if (!valid) return false;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([binary, "stop", valid], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch { return false; }
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    try { proc.kill("SIGTERM"); } catch {}
    killTimer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, killGraceMs);
  }, timeoutMs);
  try {
    const code = await proc.exited;
    return code === 0;
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  }
}

if (import.meta.main) {
  const [mode, a, b] = process.argv.slice(2);
  if (mode === "claude-stop") {
    const id = validJobId(a);
    if (!id) process.exit(2);
    process.exit(await runClaudeStop(id) ? 0 : 1);
  }
  if (mode === "term") {
    const pid = Number(a), startedAt = Number(b);
    if (!sameProcess(pid, startedAt)) process.exit(3);
    try { process.kill(pid, "SIGTERM"); process.exit(0); } catch { process.exit(1); }
  }
  process.exit(2);
}
