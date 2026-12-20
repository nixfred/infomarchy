#!/usr/bin/env bun
// Infomarchy collector — one JSON snapshot of "what is AI doing on this machine"
// plus the boring machine stats. Runs under bun, prints JSON to stdout.
// Never hardcodes a user, host or home path: everything derives from $HOME,
// XDG_*, /proc and /sys. Missing tools/dirs degrade to nulls, never crash.

import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readlinkSync, readdirSync, readSync, realpathSync, renameSync,
  unlinkSync, writeSync,
} from "fs";
import { randomUUID } from "crypto";
import { setPriority } from "os";
import { join, basename, dirname } from "path";
import { isIP } from "net";
import { get as httpGet } from "node:http";
import { Database } from "bun:sqlite";
import { localDayIndex, localDayStarts } from "./history-time";
import { githubFetchEnabled, githubRefreshDue, githubRepoFromRemote, githubSnapshot, parseGithubStoreText, refreshGithubActivity } from "./github-activity";
import { giteaConfig, giteaRefreshDue, giteaSnapshot, parseGiteaStore, refreshGiteaActivity } from "./gitea-activity";
import { attentionSignal, parseCommitSummary, parseDiffNumstat, parseGitStatus, statusHeadOid, projectHealth, repoCollisions, workspaceGroups, resourceDelta, limitForecast } from "./ai-ops";
import { deriveNotificationEvents } from "./notification-events";
import { containerEngine, containerListArgv, parseContainerList } from "./container-control";
import { fleetEnabled, fleetHostsFromEnv, fleetRefreshDue, fleetSnapshot, parseFleetStoreText, refreshFleet } from "./fleet-remote";
import { demoHermesHosts, hermesHostsEnabled, hermesHostsFromEnv, hermesHostsRefreshDue, hermesHostsSnapshot, parseHermesHostsStoreText, refreshHermesHosts, thresholdsFromEnv } from "./hermes-hosts";
import { hermesUsageRefreshDue, hermesUsageSummary, parseHermesUsageStoreText, refreshHermesUsage } from "./hermes-usage";
import { validOrcaHandle } from "./orca-focus";
import { fleetSessionsEnabled, fleetSessionsPayload, fleetSessionsRefreshDue, mergeFleetSessions, parseFleetSessionStoreText, refreshFleetSessions } from "./fleet-sessions";
import {
  GIT_CAP_LOCAL, GIT_CAP_NET, GIT_ORIGIN_RECHECK_MS, GIT_STATUS_TIMEOUT_LOCAL_MS, GIT_STATUS_TIMEOUT_NET_MS, GIT_WORKER_MAX_MS, GIT_WORKER_WIND_DOWN_MS,
  createLimiter, emptyGitEntry, gitCacheVerdict, gitStamp, gitWorkerAlive, isNetworkPath, locateGit, parseGitCache, parseGitWant, parseMountInfo,
  planGitRefresh, pruneGitCache, runPool,
  type GitCache, type GitEntry, type MountPoint,
} from "./git-cache";

const HOME = process.env.HOME || "/root";
const XDG_STATE = process.env.XDG_STATE_HOME || join(HOME, ".local/state");
const STATE_DIR = join(XDG_STATE, "infomarchy");
// Background + overlay each spawn this process. Sharing one prev.json makes
// CPU% and net rates explode when the two ticks land <1s apart (delta / tiny dt).
function instanceId(): string {
  const i = process.argv.indexOf("--id");
  const raw = i >= 0 ? String(process.argv[i + 1] || "") : "bg";
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "bg";
}
export function forceRefreshRequested(argv = process.argv): boolean {
  return argv.includes("--force-refresh");
}
const FORCE_REFRESH = forceRefreshRequested();
// Set per run by InfoModel only while a desk showing the USAGE card is on
// screen. It is an argument rather than an environment variable, so an
// inherited environment cannot claim the card is visible.
export function usageCardVisible(argv = process.argv): boolean {
  return argv.includes("--usage-visible");
}
// Both outbound usage paths spend a credential against an AI account, so both
// are off unless the operator asks for them, the same rule as
// INFOMARCHY_ALLOW_REMOTE_OLLAMA, and even then only while the USAGE card is
// visible to show the result. Local file reads stay on without either.
export function grokBillingAllowed(env: Record<string, string | undefined> = process.env, argv = process.argv): boolean {
  return env.INFOMARCHY_ALLOW_GROK_BILLING === "1" && usageCardVisible(argv);
}
export function claudeRefreshAllowed(env: Record<string, string | undefined> = process.env, argv = process.argv): boolean {
  return env.INFOMARCHY_ALLOW_CLAUDE_REFRESH === "1" && usageCardVisible(argv);
}
const PREV_FILE = join(STATE_DIR, `prev-${instanceId()}.json`);
// Shared by every collector instance: the GitHub rows are the same for the
// wallpaper and the overlay, and one 7-day store means one set of API calls.
const GITHUB_FILE = join(STATE_DIR, "github-activity.json");
const GITEA_FILE = join(STATE_DIR, "gitea-activity.json");
// Same one-writer sharing as GITHUB_FILE, so background + overlay never SSH
// out independently and double the probes.
const FLEET_FILE = join(STATE_DIR, "fleet.json");
const FLEET_SESSIONS_FILE = join(STATE_DIR, "fleet-sessions.json");
const HERMES_USAGE_FILE = join(STATE_DIR, "hermes-usage.json");
const HERMES_HOSTS_FILE = join(STATE_DIR, "hermes-hosts.json");
const now = Date.now();
const MIN_RATE_DT = 1;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_COMMAND_BYTES = 1024 * 1024;
const MAX_HTTP_BYTES = 1024 * 1024;
const MAX_COLLECTION_ITEMS = 256;
// One desk card per Grok Bot. A roster is a handful of bots; the cap only
// stops a corrupt or synthetic roster from burying every other session.
const MAX_GROK_BOT_CARDS = 12;
const MAX_MODELS = 128;
const MAX_JSON_NODES = 50_000;
const MAX_JSON_DEPTH = 24;
// InfoModel.qml caps accumulation at 2 MiB counted as 2 bytes per UTF-16 code
// unit, i.e. 1,048,576 code units. UTF-8 byte length is always >= code units,
// so a byte cap below that with framing headroom can never be rejected there.
const MAX_SNAPSHOT_BYTES = 960 * 1024;
const OUTPUT_FRAME_CHARS = 12 * 1024;
const currentAgentRaw: Record<string, number> = {};
const currentCiByRepo: Record<string, any> = {};
let currentOpencodeTotals: any = null;

// ---------------------------------------------------------------- helpers
export function readRegularFileLimited(p: string, maxBytes = MAX_FILE_BYTES, maxMs = 75): string | null {
  let fd = -1;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    // FIFOs, sockets and devices are rejected before reading. procfs/sysfs
    // pseudo-files report as regular files and are safe with O_NONBLOCK.
    if (!opened.isFile() || opened.size > maxBytes) return null;
    const started = performance.now();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      if (performance.now() - started > maxMs) return null;
      const room = maxBytes - total;
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, room + 1));
      const bytes = readSync(fd, buffer, 0, buffer.byteLength, null);
      if (bytes === 0) break;
      total += bytes;
      if (total > maxBytes) return null;
      chunks.push(buffer.subarray(0, bytes));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
function read(p: string, maxBytes = MAX_FILE_BYTES): string | null {
  return readRegularFileLimited(p, maxBytes);
}
// Append-only JSONL histories outgrow MAX_FILE_BYTES. Refusing to read one
// made a provider disappear from the desk entirely ("present: false" reads as
// "not installed"). The dashboard only ever shows the last 7 days, so keep the
// tail and drop the leading partial line.
export function dropPartialFirstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline < 0 ? "" : text.slice(newline + 1);
}
export function readHistoryTail(path: string, maxBytes = MAX_FILE_BYTES): string | null {
  const whole = readRegularFileLimited(path, maxBytes);
  if (whole !== null) return whole;
  const tail = readRegularFileTail(path, maxBytes);
  return tail === null ? null : dropPartialFirstLine(tail);
}
// First bytes only. Codex rollout files reach tens of MB (they embed the full
// transcript), but the session_meta header we need sits in the first line.
export function readRegularFileHead(path: string, maxBytes: number): string | null {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buffer, 0, maxBytes, 0);
    return bytes > 0 ? buffer.subarray(0, bytes).toString("utf8") : null;
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
function readRegularFileTail(path: string, maxBytes: number, maxMs = 150): string | null {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size <= maxBytes) return null;
    const started = performance.now();
    const chunks: Buffer[] = [];
    let position = opened.size - maxBytes;
    let total = 0;
    while (total < maxBytes) {
      if (performance.now() - started > maxMs) return null;
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total));
      const bytes = readSync(fd, buffer, 0, buffer.byteLength, position);
      if (bytes === 0) break;
      position += bytes;
      total += bytes;
      chunks.push(buffer.subarray(0, bytes));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
// JSON.parse happily yields {"toString":0}: an own property shadowing
// Object.prototype, so String(x) / Date.parse(x) throw "No default value".
// Every external JSON source (history lines, usage caches, Ollama, hyprctl,
// gh, hostile files) passes through here, so strip the shadowing keys once
// instead of guarding hundreds of coercion sites.
const COERCION_TRAPS = ["toString", "valueOf", "__proto__", "constructor", "prototype", "toJSON"];
export function structureWithinBudget(value: unknown, maxNodes = MAX_JSON_NODES, maxDepth = MAX_JSON_DEPTH): boolean {
  const stack: Array<{ value: any; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const item = stack.pop()!;
    if (++nodes > maxNodes || item.depth > maxDepth) return false;
    if (!item.value || typeof item.value !== "object") continue;
    if (!Array.isArray(item.value))
      for (const trap of COERCION_TRAPS) if (Object.prototype.hasOwnProperty.call(item.value, trap)) delete item.value[trap];
    const values = Array.isArray(item.value) ? item.value : Object.values(item.value);
    if (values.length > MAX_COLLECTION_ITEMS * 8) return false;
    for (const child of values) stack.push({ value: child, depth: item.depth + 1 });
  }
  return true;
}
export function parseJsonBounded(text: string, maxNodes = MAX_JSON_NODES, maxDepth = MAX_JSON_DEPTH): any {
  try {
    const value = JSON.parse(text);
    return structureWithinBudget(value, maxNodes, maxDepth) ? value : null;
  } catch { return null; }
}
function readJson(p: string): any {
  const text = read(p);
  return text === null ? null : parseJsonBounded(text);
}
function ls(p: string): string[] { try { return readdirSync(p); } catch { return []; } }

export function ensurePrivateStateDir(path: string): boolean {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    let state = lstatSync(path);
    const uid = typeof process.getuid === "function" ? process.getuid() : state.uid;
    if (state.isSymbolicLink() || !state.isDirectory() || state.uid !== uid) return false;
    if ((state.mode & 0o077) !== 0) chmodSync(path, 0o700);
    state = lstatSync(path);
    return !state.isSymbolicLink() && state.isDirectory() && state.uid === uid && (state.mode & 0o077) === 0;
  } catch { return false; }
}
// A collector killed between open() and rename() leaves its temp file behind
// and the finally-block never runs. Sweep our own stale ones so the state dir
// cannot fill with orphans.
export function reapStateTempFiles(directory: string, ttlMs = 10 * 60 * 1000, stamp = Date.now()): number {
  let removed = 0;
  for (const name of ls(directory)) {
    if (!/^\..+\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name)) continue;
    try {
      const path = join(directory, name);
      const state = lstatSync(path);
      if (!state.isFile() || stamp - state.mtimeMs <= ttlMs) continue;
      unlinkSync(path);
      removed++;
    } catch {}
  }
  return removed;
}
export function writePrivateStateFile(directory: string, name: string, text: string): boolean {
  if (!/^[A-Za-z0-9_.-]{1,96}$/.test(name) || Buffer.byteLength(text) > MAX_FILE_BYTES) return false;
  if (!ensurePrivateStateDir(directory)) return false;
  const temporary = join(directory, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  let fd = -1;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const data = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < data.byteLength) offset += writeSync(fd, data, offset, data.byteLength - offset);
    fsyncSync(fd);
    closeSync(fd); fd = -1;
    // rename replaces a hostile destination symlink itself; it never follows it.
    renameSync(temporary, join(directory, name));
    reapStateTempFiles(directory);
    return true;
  } catch { return false; }
  finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
    try { unlinkSync(temporary); } catch {}
  }
}
async function boundedStream(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(joined);
}
// A killed tool can leave a grandchild holding our stdout pipe (sh → sleep,
// gh → git, git → credential helper). Waiting for EOF then blocks for the
// grandchild's lifetime, and under Quickshell there is no outer timeout: the
// collector Process stays "running" and every tick is skipped. Race the read
// against the budget and give up on the pipe; runCollector() exits explicitly
// so a dangling read cannot keep the event loop alive either.
const KILL_GRACE_MS = 250;
// Firm deadline: SIGTERM, a bounded grace period, then SIGKILL, then reap.
// A child that ignores TERM is not allowed to outlive the collector.
export async function terminate(proc: { kill: (signal?: any) => void; exited: Promise<number>; exitCode: number | null; signalCode: string | null }, graceMs = KILL_GRACE_MS): Promise<void> {
  const alive = () => proc.exitCode === null && proc.signalCode === null;
  if (!alive()) return;
  try { proc.kill("SIGTERM"); } catch {}
  await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, graceMs))]);
  if (alive()) {
    try { proc.kill("SIGKILL"); } catch {}
    await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, graceMs))]);
  }
}
async function run(cmd: string[], timeoutMs = 1500, cwd?: string, env?: Record<string, string>): Promise<string> {
  return await runCommand(cmd, timeoutMs, cwd, env) ?? "";
}
// Socket enumeration needs to distinguish a successful empty result from failure.
async function runCommand(cmd: string[], timeoutMs: number, cwd?: string, env?: Record<string, string>, requireSuccess = false): Promise<string | null> {
  try {
    const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "ignore" });
    let expired: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<null>(resolve => { expired = setTimeout(() => resolve(null), timeoutMs); });
    try {
      const out = await Promise.race([boundedStream(proc.stdout, MAX_COMMAND_BYTES), deadline]);
      if (out === null) { await terminate(proc); return null; }
      // Output complete; give the child a moment to exit on its own, then insist.
      await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, KILL_GRACE_MS))]);
      await terminate(proc);
      return requireSuccess && proc.exitCode !== 0 ? null : out;
    } finally {
      if (expired) clearTimeout(expired);
    }
  } catch { return null; }
}
// Observational git in an agent cwd must not honour repo-configured helpers
// (core.fsmonitor, hooks, diff.external, credential.helper, global/system
// config). Command-line -c wins over local include.path. --no-ext-diff and
// --no-textconv belong on diff only: rev-parse rejects unknown flags.
export const GIT_OBSERVE_FLAGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "diff.external=",
  "-c", "credential.helper=",
  "-c", "core.quotePath=off",
] as const;
export function observationalGitEnv(base: NodeJS.Dict<string> | NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}
export function observationalGitCommand(cwd: string, args: string[]): string[] {
  return ["git", "-C", cwd, ...GIT_OBSERVE_FLAGS, ...args];
}

// A worktree directory is often named by an id rather than by the project.
// no-mistakes puts agents in ~/.no-mistakes/worktrees/<repo-hash>/<ULID>, and
// Orca and git worktrees do their own version of this, so the card's name came
// out as "01M44FH4T8YW63W98ZCHT8FR2N" and the generated topic then echoed it
// back as "Improving 01M44FH4T8YW63W98ZCHT8FR2N": a card carrying no
// information at all. The real name is recoverable, so recover it.
const OPAQUE_DIR = [
  /^[0-9A-HJKMNP-TV-Z]{26}$/i,      // ULID (no I, L, O, U)
  /^[0-9a-f]{8,}$/i,                // hex id, e.g. a worktree hash
  /^[0-9a-f-]{32,}$/i,              // UUID with dashes
  /^\d+$/,                          // a bare number
];
export function opaqueProjectName(name: string): boolean {
  const value = String(name || "").trim();
  if (!value || value.length < 6) return false;
  return OPAQUE_DIR.some(pattern => pattern.test(value));
}
// Last path segment of a remote URL, without .git. Handles both
// https://host/owner/repo(.git) and git@host:owner/repo(.git).
export function repoNameFromRemote(url: unknown): string {
  const raw = String(url || "").trim().replace(/\.git$/, "").replace(/\/+$/, "");
  if (!raw) return "";
  const name = raw.split(/[\/:]/).filter(Boolean).pop() || "";
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) && !opaqueProjectName(name) ? name : "";
}
// Which filesystem class a directory is on decides how many git processes may
// touch it at once. Every poll's git used to start at the same moment, which on
// NFS is what turned a slow status into a stuck one. The mount table is read
// once per process and each answer is remembered.
let mountTable: MountPoint[] | null = null;
const networkPathMemo = new Map<string, boolean>();
export function networkFs(path: string): boolean {
  const cached = networkPathMemo.get(path);
  if (cached !== undefined) return cached;
  let real = path;
  try { real = realpathSync(path); } catch {}
  if (mountTable === null) mountTable = parseMountInfo(readRegularFileLimited("/proc/self/mountinfo", 1024 * 1024) || "");
  const result = isNetworkPath(real, mountTable, HOME);
  if (networkPathMemo.size < 512) networkPathMemo.set(path, result);
  return result;
}
export const gitLimiters = { net: createLimiter(GIT_CAP_NET), local: createLimiter(GIT_CAP_LOCAL) };
export function gitLimiterFor(cwd: string) { return networkFs(cwd) ? gitLimiters.net : gitLimiters.local; }
function observationalGit(cwd: string, args: string[], timeoutMs: number): Promise<string> {
  return gitLimiterFor(cwd)(() => run(observationalGitCommand(cwd, args), timeoutMs, undefined, observationalGitEnv()));
}
async function fetchJson(url: string, ms = 600): Promise<any> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) return null;
    const text = await boundedStream(r.body, MAX_HTTP_BYTES);
    if (text === null) return null;
    const payload = parseJsonBounded(text);
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch { return null; }
}
function finiteSize(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.min(number, Number.MAX_SAFE_INTEGER) : 0;
}
function uiString(value: unknown, limit = 512): string {
  // Objects and arrays from external JSON are never text; "[object Object]"
  // on a card is a bug, and a shadowed toString used to throw here.
  if (value === null || value === undefined || typeof value === "object" || typeof value === "function") return "";
  // Every Text in the dashboard is textFormat: PlainText, so markup needs no
  // escaping — and escaping "&" turned ~/R&D into a directory that does not
  // exist when the same string fed Open Project / Resume / the clipboard.
  return String(value).slice(0, limit).replace(/[\u0000-\u001f\u007f]/g, " ");
}
// Arrays carry the recent-prompt rows (up to 1000 for heatmap drill-down);
// a 256 cap here silently threw away 3/4 of them while recentTruncated still
// said false. Byte and node budgets bound the frame regardless.
const MAX_UI_ARRAY_ITEMS = 1024;
function sanitizeForUi(value: any, depth = 0): any {
  if (depth > 12) return null;
  if (typeof value === "string") return uiString(value);
  if (Array.isArray(value)) return value.slice(0, MAX_UI_ARRAY_ITEMS).map(item => sanitizeForUi(item, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, any> = {};
    for (const [rawKey, item] of Object.entries(value).slice(0, MAX_COLLECTION_ITEMS)) {
      const key = uiString(rawKey, 128);
      if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
      result[key] = sanitizeForUi(item, depth + 1);
    }
    return result;
  }
  return value;
}

export function parseExternalIpTrace(value: unknown): string | null {
  const line = String(value || "").split("\n").find(entry => entry.startsWith("ip="));
  const address = String(line || "").slice(3).trim();
  return address.length <= 64 && isIP(address) !== 0 ? address : null;
}
export function externalIpCacheFresh(cached: any, stamp = Date.now()): boolean {
  const checkedAt = Number(cached && cached.checkedAt);
  return Number.isFinite(checkedAt) && checkedAt > 0 && stamp >= checkedAt && stamp - checkedAt < 15 * 60 * 1000;
}
async function externalIp() {
  const cached = prev.externalIp || {};
  // Cache failures too, otherwise a disconnected host would retry every tick.
  if (!FORCE_REFRESH && externalIpCacheFresh(cached, now)) return cached;
  if (process.env.INFOMARCHY_SKIP_EXTERNAL_IP === "1") return { address: cached.address || null, checkedAt: now };
  try {
    const response = await fetch("https://1.1.1.1/cdn-cgi/trace", { signal: AbortSignal.timeout(1200) });
    const trace = response.ok ? await boundedStream(response.body, 16 * 1024) : null;
    const address = trace === null ? null : parseExternalIpTrace(trace);
    return { address, checkedAt: now };
  } catch {
    return { address: cached.address || null, checkedAt: now };
  }
}
const prev = readJson(PREV_FILE) || {};
const dt = prev.ts ? (now - prev.ts) / 1000 : 0;

// GitHub activity heatmap feed (see github-activity.ts). Cached on disk and
// refreshed at most every five minutes; a tick that finds the cache fresh
// costs one small file read. Only the wallpaper collector refreshes and
// writes — the overlay's collector reads the same file — so two instances
// never race each other's fetches. INFOMARCHY_SKIP_GITHUB=1 never calls gh.
// HARD REFRESH from the overlay is the one exception, and the write is an
// atomic rename, so the later writer wins.
const GITHUB_WRITER = instanceId() !== "overlay";
async function githubActivity() {
  const ghAvailable = !!Bun.which("gh");
  const store = parseGithubStoreText(read(GITHUB_FILE));
  const githubDue = FORCE_REFRESH || githubRefreshDue(store, now);
  if ((GITHUB_WRITER || FORCE_REFRESH) && ghAvailable && githubFetchEnabled() && githubDue) {
    await refreshGithubActivity(store, now, run, ghAvailable);
    try { writePrivateStateFile(STATE_DIR, basename(GITHUB_FILE), JSON.stringify(store)); } catch {}
  }
  return githubSnapshot(store, now, heatDays, activityCellIndex, ghAvailable);
}

// tea supplies the server and credentials; the same single-writer rule as
// GitHub keeps the desktop and overlay on one private activity cache.
async function giteaActivity() {
  const configRoot = process.env.XDG_CONFIG_HOME || join(HOME, ".config");
  const config = giteaConfig(read(join(configRoot, "tea/config.yml"), 256 * 1024));
  const store = parseGiteaStore(read(GITEA_FILE), config.key);
  if (instanceId() !== "overlay" && config.state === "ready" && giteaRefreshDue(store, now)) {
    await refreshGiteaActivity(store, config, now);
    try { writePrivateStateFile(STATE_DIR, basename(GITEA_FILE), JSON.stringify(store)); } catch {}
  }
  return giteaSnapshot(store, config, now, heatDays, activityCellIndex);
}

// Fleet: other machines' AI agents, seen over SSH (see fleet-remote.ts).
// Same cache-then-refresh shape as githubActivity() above, since this
// process is re-invoked fresh every tick and has no other place to keep a
// refresh clock. Unconfigured (no INFOMARCHY_FLEET_HOSTS) costs one env read
// and nothing else — no probe, no state file, no card.
const FLEET_WRITER = instanceId() !== "overlay";
async function fleetActivity() {
  const hosts = fleetHostsFromEnv();
  if (!hosts.length || !fleetEnabled()) return [];
  const store = parseFleetStoreText(read(FLEET_FILE));
  let rows;
  if (FLEET_WRITER && fleetRefreshDue(store, now)) {
    const refreshed = await refreshFleet(store, now, hosts, run, providerOf);
    try { writePrivateStateFile(STATE_DIR, basename(FLEET_FILE), JSON.stringify(refreshed)); } catch {}
    rows = fleetSnapshot(refreshed);
  } else {
    const wanted = new Set(hosts.map(h => h.host));
    rows = fleetSnapshot({ ...store, results: store.results.filter(r => wanted.has(r.host)) });
  }
  return await attachFleetSessions(rows, hosts);
}

// Per-session detail for those same hosts, merged onto the rows above (see
// fleet-sessions.ts). A host that cannot answer the richer probe keeps the ps
// row it already has, so this can only add detail, never take a row away.
const FLEET_SESSIONS_WRITER = instanceId() !== "overlay";
async function attachFleetSessions(rows: any[], hosts: ReturnType<typeof fleetHostsFromEnv>) {
  if (!rows.length || !fleetSessionsEnabled()) return rows;
  const store = parseFleetSessionStoreText(read(FLEET_SESSIONS_FILE));
  if (FLEET_SESSIONS_WRITER && fleetSessionsRefreshDue(store, hosts, now)) {
    const refreshed = await refreshFleetSessions(store, now, hosts, run);
    try { writePrivateStateFile(STATE_DIR, basename(FLEET_SESSIONS_FILE), JSON.stringify(refreshed)); } catch {}
    return mergeFleetSessions(rows, refreshed);
  }
  return mergeFleetSessions(rows, store);
}

// HERMES HOSTS: read-only overview of remote Hermes agent hosts (see
// hermes-hosts.ts). Same disk-persisted throttle as FLEET; the overlay reads
// the store and never probes. Unconfigured it costs one env read and the
// snapshot carries no key at all.
const HERMES_HOSTS_WRITER = instanceId() !== "overlay";
async function hermesHostsActivity() {
  const hosts = hermesHostsFromEnv();
  if (!hosts.length || !hermesHostsEnabled()) return undefined;
  let store = parseHermesHostsStoreText(read(HERMES_HOSTS_FILE));
  if (HERMES_HOSTS_WRITER && hermesHostsRefreshDue(store, now)) {
    store = await refreshHermesHosts(store, now, hosts, run);
    try { writePrivateStateFile(STATE_DIR, basename(HERMES_HOSTS_FILE), JSON.stringify(store)); } catch {}
  }
  // Only configured hosts are shown: a host removed from the env disappears
  // even while its old result is still on disk.
  const wanted = new Set(hosts.map(h => h.host));
  return hermesHostsSnapshot({ ...store, results: store.results.filter(r => wanted.has(r.host)) }, now, thresholdsFromEnv());
}

// Hermes/OpenRouter model usage, read from the same configured hosts (see
// hermes-usage.ts for why this reads Hermes's own billing ledger instead of
// calling OpenRouter directly). Same one-writer-shares-with-overlay and
// disk-persisted-throttle shape as fleetActivity() above.
const HERMES_USAGE_WRITER = instanceId() !== "overlay";
async function hermesUsageActivity() {
  const hosts = fleetHostsFromEnv();
  if (!hosts.length || !fleetEnabled()) return null;
  const store = parseHermesUsageStoreText(read(HERMES_USAGE_FILE));
  let current = store;
  if (HERMES_USAGE_WRITER && hermesUsageRefreshDue(store, now)) {
    current = await refreshHermesUsage(store, now, hosts, run);
    try { writePrivateStateFile(STATE_DIR, basename(HERMES_USAGE_FILE), JSON.stringify(current)); } catch {}
  }
  const summary = hermesUsageSummary(current, heatDays.map(localDayKey));
  if (!summary) return null;
  // MONTHLY comes straight from OpenRouter's key-usage API (via Hermes's
  // cache), the only source with a real account-wide budget — there is
  // nothing analogous to derive from the local ledger, so this limit bar
  // exists only when that read succeeded.
  const limits = summary.monthlyLimit
    ? [{ label: "MONTHLY", title: "Monthly", percent: summary.monthlyLimit.percent }]
    : [];
  const usage = normalizeUsage({
    name: "Hermes", ready: true, tierLabel: "",
    todayPrompts: summary.todayPrompts, totalPrompts: summary.totalPrompts,
    todaySessions: summary.todaySessions, totalSessions: summary.totalSessions,
    todayTotalTokens: summary.todayTotalTokens,
    modelUsage: summary.modelUsage, todayTokensByModel: summary.todayTokensByModel, modelSessions: summary.modelSessions,
    recentDays: summary.recentDays, limits,
    // Verified live this figure can diverge sharply from reality: the local
    // ledger only goes back to whenever Hermes's session tracking last
    // started, not true lifetime OpenRouter spend, so "ledger" is a
    // fallback — say so — and "openrouter" (the account's own key-usage
    // API) is the trustworthy case.
    usageStatusText: summary.costSource === "openrouter"
      ? "cost from OpenRouter's own key-usage API (Hermes-cached) — tokens from Hermes's local session ledger"
      : "estimated from Hermes's local session ledger only — not lifetime OpenRouter spend, and not a verified invoice",
  });
  // pricing.json is a pinned LiteLLM snapshot with no entries for most
  // OpenRouter model ids (deepseek/deepseek-v4.1-flash among them), so the
  // normalizeUsage() pass above reports this unpriced regardless of source.
  // summary.costLifetimeUsd/costTodayUsd already picked the best available
  // number (OpenRouter's own account figure when present, else the
  // ledger's per-row sum) — see hermes-usage.ts's module header.
  const totals = usage.value.totals;
  const priced = totals.inputTokens + totals.outputTokens + totals.cacheReadInputTokens + totals.cacheCreationInputTokens > 0 || summary.costSource === "openrouter";
  usage.value = { lifetime: summary.costLifetimeUsd, today: summary.costTodayUsd, pricedShare: priced ? 1 : 0, unpriced: [], totals };
  return usage;
}

// ---------------------------------------------------------------- machine
export function cpuPctFromCounters(idle: number, total: number, prevIdle: number, prevTotal: number): number | null {
  if (![idle, total, prevIdle, prevTotal].every(Number.isFinite) || total <= prevTotal) return null;
  const raw = 100 * (1 - (idle - prevIdle) / (total - prevTotal));
  return Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : null;
}
function cpu() {
  const line = (read("/proc/stat") || "").split("\n")[0].split(/\s+/).slice(1).map(Number);
  const idle = line[3] + line[4], total = line.reduce((a, b) => a + b, 0);
  let pct: number | null = null;
  if (prev.cpu && total > prev.cpu.total && dt >= MIN_RATE_DT) {
    pct = cpuPctFromCounters(idle, total, prev.cpu.idle, prev.cpu.total);
  } else if (dt > 0 && dt < MIN_RATE_DT && typeof prev.cpu?.pct === "number" && Number.isFinite(prev.cpu.pct)) {
    pct = Math.max(0, Math.min(100, prev.cpu.pct));
  }
  const load = (read("/proc/loadavg") || "0 0 0").split(" ").slice(0, 3).map(Number);
  const cores = (read("/proc/cpuinfo") || "").split("\n").filter(l => l.startsWith("processor")).length;
  return { pct, load, cores, _raw: { idle, total } };
}
function mem() {
  const m: Record<string, number> = {};
  for (const l of (read("/proc/meminfo") || "").split("\n")) {
    const [k, v] = l.split(":"); if (v) m[k.trim()] = parseInt(v) * 1024;
  }
  const total = m.MemTotal || 0, avail = m.MemAvailable || 0;
  return { total, used: total - avail, pct: total ? 100 * (total - avail) / total : null,
    swapTotal: m.SwapTotal || 0, swapUsed: (m.SwapTotal || 0) - (m.SwapFree || 0) };
}
// GNU df rows are short. A lazy path wildcard plus `\s+` rescans a long
// whitespace run in quadratic time, and the display cap runs only after a
// successful parse, so an oversized row is refused before any field walk.
const DF_ROW_MAX_CHARS = 4096;

function isDfWhitespace(code: number): boolean {
  // Same set as JavaScript `\s` / String.trim, so column padding matches the
  // previous parser on real `df` text.
  return code === 9 || code === 10 || code === 11 || code === 12 || code === 13
    || code === 32 || code === 0xa0 || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
    || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

function dfDigits(text: string): boolean {
  if (!text) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

// Peel size, used and avail off the right. The remainder is the mount and
// must start with "/". One pass, leftward: trailing padding is the separator,
// so a path cannot keep trailing spaces. Extra numeric words stay in the path.
function peelDfRow(line: string): { mount: string; size: number; used: number; avail: number } | null {
  let end = line.length;
  const fields: string[] = [];
  for (let n = 0; n < 3; n++) {
    let i = end;
    while (i > 0 && !isDfWhitespace(line.charCodeAt(i - 1))) i--;
    if (!dfDigits(line.slice(i, end))) return null;
    fields.push(line.slice(i, end));
    while (i > 0 && isDfWhitespace(line.charCodeAt(i - 1))) i--;
    if (i === 0) return null;
    end = i;
  }
  const mount = line.slice(0, end);
  if (mount.charCodeAt(0) !== 47) return null;
  return { mount, size: Number(fields[2]), used: Number(fields[1]), avail: Number(fields[0]) };
}

export function parseDfRows(out: string): any[] {
  const rows = String(out || "").trim().split("\n").slice(1);
  const seen = new Set<string>(); const res: any[] = [];
  for (const row of rows) {
    if (row.length > DF_ROW_MAX_CHARS) continue;
    // GNU df pads the final three numeric columns, but does not quote spaces
    // inside the mount path. Splitting every word loses mounted home volumes.
    const parsed = peelDfRow(row.trim());
    if (!parsed || seen.has(parsed.mount)) continue;
    const { mount, size, used, avail } = parsed;
    // A non-numeric column used to produce NaN → null → an empty meter for "/".
    // `seen` is recorded only after this check, so a zero-size row does not
    // block a later valid row for the same mount (that mount is recovered).
    // Ordering: the first valid row for a full path wins, and same-size /
    // same-used suppression keeps the earlier valid mount. A recovered row
    // therefore cannot replace a different mount that was already kept.
    if (![size, used, avail].every(n => Number.isFinite(n) && n >= 0) || size <= 0) continue;
    seen.add(mount);
    // btrfs subvolumes (/ and /home on one pool) report identical numbers — show once
    if (res.some(x => x.size === size && x.used === used)) continue;
    res.push({ mount: uiString(mount, 128), size, used, avail, pct: 100 * used / size });
  }
  return res;
}
async function disk() {
  return parseDfRows(await run(["df", "-B1", "--output=target,size,used,avail", "/", HOME]));
}
export function validNetDevice(value: unknown): string {
  const dev = String(value || "");
  return /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/.test(dev) ? dev : "";
}
async function net() {
  const route = await run(["ip", "-j", "route", "get", "1.1.1.1"], 800);
  let raw = ""; try { raw = parseJsonBounded(route, 2048, 12)?.[0]?.dev || ""; } catch {}
  const dev = validNetDevice(raw);
  if (!dev) return { dev: null };
  const rx = +(read(`/sys/class/net/${dev}/statistics/rx_bytes`) || 0);
  const tx = +(read(`/sys/class/net/${dev}/statistics/tx_bytes`) || 0);
  let rxRate: number | null = null, txRate: number | null = null;
  if (prev.net && prev.net.dev === dev && dt >= MIN_RATE_DT) {
    rxRate = Math.max(0, (rx - prev.net.rx) / dt); txRate = Math.max(0, (tx - prev.net.tx) / dt);
  } else if (prev.net && prev.net.dev === dev && dt > 0 && dt < MIN_RATE_DT) {
    rxRate = prev.net.rxRate ?? null; txRate = prev.net.txRate ?? null;
  }
  const wireless = existsSync(`/sys/class/net/${dev}/wireless`);
  let ssid: string | null = null, signal: number | null = null, freq: number | null = null, bitrate: string | null = null;
  if (wireless) {
    const link = await run(["iw", "dev", dev, "link"], 800);
    ssid = link.match(/SSID:\s*(.+)/)?.[1]?.trim() || null;
    signal = link.match(/signal:\s*(-?\d+)/) ? +link.match(/signal:\s*(-?\d+)/)![1] : null;
    freq = link.match(/freq:\s*(\d+)/) ? +link.match(/freq:\s*(\d+)/)![1] : null;
    bitrate = link.match(/tx bitrate:\s*([\d.]+ \S+)/)?.[1] || null;
    if (signal === null) {
      const w = (read("/proc/net/wireless") || "").split("\n").find(l => l.includes(dev + ":"));
      if (w) signal = parseFloat(w.trim().split(/\s+/)[3]);
    }
  }
  const ip = await run(["ip", "-j", "-4", "addr", "show", dev], 800);
  let addr: string | null = null; try { addr = parseJsonBounded(ip, 4096, 12)?.[0]?.addr_info?.[0]?.local || null; } catch {}
  return { dev, wireless, ssid, signal, freq, bitrate, addr, rx, tx, rxRate, txRate };
}
async function ping() {
  const out = await run(["ping", "-n", "-c", "1", "-W", "1", "1.1.1.1"], 1500);
  const m = out.match(/time=([\d.]+)/);
  const ms = m ? Number(m[1]) : NaN;
  // Infinity serializes as null and QML then calls null.toFixed(); require a sane value.
  const ok = Number.isFinite(ms) && ms >= 0 && ms < 60_000;
  return { host: "1.1.1.1", label: "cloudflare", ms: ok ? ms : null, ok };
}
export function readBattery(powerSupplyDir = "/sys/class/power_supply"): { name: string; pct: number; status: string } | null {
  for (const d of ls(powerSupplyDir)) {
    const base = `${powerSupplyDir}/${d}`;
    if ((read(`${base}/type`) || "").trim() !== "Battery") continue;
    // Wireless peripherals (mice, keyboards, headsets) expose type=Battery
    // with scope=Device; only system batteries count here.
    if ((read(`${base}/scope`) || "").trim() === "Device") continue;
    const cap = read(`${base}/capacity`), st = read(`${base}/status`);
    if (cap) return { name: d, pct: +cap, status: (st || "").trim() };
  }
  return null;
}
function battery() {
  return readBattery();
}
export function parseGpuLine(out: string): { name: string; util: number; memUsed: number; memTotal: number; temp: number } | null {
  const r = String(out || "").trim().split("\n")[0]?.split(",").map(s => s.trim());
  if (!r || r.length < 5 || !r[0]) return null;
  const numbers = r.slice(1, 5).map(Number);
  // ",,,," parses to five empty strings and +"" is 0 — that rendered a GPU
  // named "" with 0/0 memory. Require a name and finite, non-negative numbers.
  if (!numbers.every(n => Number.isFinite(n) && n >= 0) || numbers[2] <= 0) return null;
  return { name: uiString(r[0], 96), util: numbers[0], memUsed: numbers[1] * 1048576, memTotal: numbers[2] * 1048576, temp: numbers[3] };
}
async function gpu() {
  if (!Bun.which("nvidia-smi")) return null;
  const out = await run(["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"], 1200);
  return parseGpuLine(out);
}
function temp() {
  let best: number | null = null;
  for (const z of ls("/sys/class/thermal")) {
    if (!z.startsWith("thermal_zone")) continue;
    const t = read(`/sys/class/thermal/${z}/temp`); if (!t) continue;
    const v = +t / 1000; if (v > 0 && (best === null || v > best)) best = v;
  }
  return best;
}
function uptime() { return parseFloat((read("/proc/uptime") || "0").split(" ")[0]); }

// ---------------------------------------------------------------- processes
type Proc = { pid: number; ppid: number; cmd: string[]; start: number; cwd: string };
const CLK_TCK = 100;
const btime = +((read("/proc/stat") || "").split("\n").find(l => l.startsWith("btime")) || "btime 0").split(" ")[1];
// Cheap pass: argv only. stat/cwd are read lazily for matched pids + ancestors.
const cmdByPid = new Map<number, string[]>();
const infoCache = new Map<number, Proc | null>();
function scanProcs(): number[] {
  const pids: number[] = [];
  for (const d of ls("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const cmdline = read(`/proc/${d}/cmdline`); if (!cmdline) continue;
    cmdByPid.set(+d, cmdline.split("\0").filter(Boolean)); pids.push(+d);
  }
  return pids;
}
function info(pid: number): Proc | null {
  if (infoCache.has(pid)) return infoCache.get(pid)!;
  const stat = read(`/proc/${pid}/stat`);
  let p: Proc | null = null;
  if (stat) {
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    let cwd = ""; try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch {}
    p = { pid, ppid: +after[1], cmd: cmdByPid.get(pid) || [], start: (btime + +after[19] / CLK_TCK) * 1000, cwd };
  }
  infoCache.set(pid, p); return p;
}
// Hermes runs a launcher, an Electron app and a backend as separate processes
// and records the live session against the backend's pid, not the launcher the
// card is built from. Read the lease file and match on the agent's own tree.
function hermesLeaseEntries(raw: unknown): any[] {
  const entries = (raw && typeof raw === "object" && Array.isArray((raw as any).entries)) ? (raw as any).entries : [];
  return entries.slice(0, MAX_COLLECTION_ITEMS).filter((entry: any) => entry && typeof entry === "object");
}
// Gateway chats key their session by route, e.g.
// "agent:main:local:dm:local-<64 hex>": colons, and longer than the
// 128-character ids the other providers use.
export function hermesSessionId(value: unknown): string {
  const id = String(value || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9_:-]{7,255}$/.test(id) ? id : "";
}
export function cleanProviderSessionId(provider: string, value: unknown): string {
  return provider === "hermes" ? hermesSessionId(value) : cleanSessionId(value);
}
export function hermesSessionByPid(raw: unknown): Map<number, string> {
  const byPid = new Map<number, string>();
  for (const entry of hermesLeaseEntries(raw)) {
    const id = hermesSessionId(entry.session_id);
    const pid = Number(entry.pid);
    if (id && Number.isInteger(pid) && pid > 0) byPid.set(pid, id);
  }
  return byPid;
}
// The gateway holds a chat's lease only while that chat runs a turn, so a
// gateway pid with a lease is busy right now.
export function hermesTurnPids(raw: unknown): Set<number> {
  const pids = new Set<number>();
  for (const entry of hermesLeaseEntries(raw)) {
    const pid = Number(entry.pid);
    if (String(entry.surface || "").startsWith("gateway") && hermesSessionId(entry.session_id) && Number.isInteger(pid) && pid > 0)
      pids.add(pid);
  }
  return pids;
}
// A gateway chat stays open in state.db (ended_at NULL) between turns, while
// its lease lasts only one turn. Open chats active within the last day keep
// the gateway on the desk; the view's quiet rule hides it after the usual
// idle window, the same as any other card.
export const HERMES_CHAT_WINDOW_MS = 24 * 3600_000;
export function hermesOpenGatewayChats(rows: unknown, stamp = now): string[] {
  const list = Array.isArray(rows) ? rows.slice(0, MAX_COLLECTION_ITEMS) : [];
  return list
    .map((row: any) => ({ id: cleanSessionId(row?.id), key: hermesSessionId(row?.session_key), at: hermesTimestampMs(row?.last_activity_at) }))
    .filter(chat => chat.id && chat.key && chat.at && stamp - chat.at <= HERMES_CHAT_WINDOW_MS && chat.at <= stamp + 60_000)
    .sort((a, b) => b.at - a.at)
    .map(chat => chat.id);
}
function hermesCommandArgs(cmd: string[]): string[] | null {
  const boot = hermesBootstrapArgs(cmd);
  if (boot) return boot;
  const limit = INTERPRETERS.test(cmd[0] || "") ? Math.min(cmd.length, 3) : Math.min(cmd.length, 1);
  const re = /(^|\/)(hermes|hermes_cli\.main)(\.js|\.mjs|\.py)?$/;
  for (let idx = 0; idx < limit; idx++) {
    if (re.test(cmd[idx] || "")) return cmd.slice(idx + 1);
  }
  return null;
}
export function hermesIsGateway(cmd: string[]): boolean {
  const args = hermesCommandArgs(cmd);
  return !!args && (args.find(a => !a.startsWith("-")) || "") === "gateway";
}
function hermesGatewayChats(): string[] {
  const home = process.env.HERMES_HOME || join(HOME, ".hermes");
  const path = join(home, "state.db");
  try { if (!lstatSync(path).isFile()) return []; } catch { return []; }
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    return hermesOpenGatewayChats(db.query(`
      SELECT id, session_key, last_activity_at FROM sessions
       WHERE ended_at IS NULL AND session_key IS NOT NULL
         AND ifnull(archived, 0) = 0 AND ifnull(hidden, 0) = 0
         AND ifnull(source, '') NOT IN ('cron')
       ORDER BY last_activity_at DESC LIMIT 50
    `).all());
  } catch { return []; } finally { try { db?.close(); } catch {} }
}
// Recent Tasks leaves out hidden sessions, and Hermes Desktop's Bot Chat is
// one, so its card never got a last-prompt time and the quiet rule hid it as
// idle since the backend started. Read only the time of each live card's last
// prompt (never its text) straight from state.db.
export function attachHermesPromptTimes(sessions: any[], lastPromptAt: Map<string, number>): any[] {
  for (const session of sessions) {
    if (session?.provider !== "hermes" || Number(session.topicAt) > 0) continue;
    const ids = Array.isArray(session.sessionIds) ? session.sessionIds : [];
    const at = Math.max(0, ...ids.map((id: any) => lastPromptAt.get(String(id)) || 0));
    if (at > 0) session.topicAt = at;
  }
  return sessions;
}
function hermesLastPromptTimes(sessions: any[]): Map<string, number> {
  const out = new Map<string, number>();
  const ids = [...new Set(sessions.filter(s => s?.provider === "hermes")
    .flatMap(s => (Array.isArray(s.sessionIds) ? s.sessionIds : []).map((id: any) => cleanProviderSessionId("hermes", id)).filter(Boolean)))].slice(0, 64);
  if (!ids.length) return out;
  const home = process.env.HERMES_HOME || join(HOME, ".hermes");
  const path = join(home, "state.db");
  try { if (!lstatSync(path).isFile()) return out; } catch { return out; }
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const rows = db.query(`SELECT session_id, max(timestamp) AS ts FROM messages
       WHERE role = 'user' AND ifnull(active, 1) = 1 AND session_id IN (${ids.map(() => "?").join(",")})
       GROUP BY session_id`).all(...ids) as any[];
    for (const row of rows) {
      const ts = hermesTimestampMs(row.ts);
      if (ts && plausibleTimestamp(ts) && ts <= now + 60_000) out.set(String(row.session_id), ts);
    }
  } catch {} finally { try { db?.close(); } catch {} }
  return out;
}
function hermesLeases(): unknown {
  const home = process.env.HERMES_HOME || join(HOME, ".hermes");
  return readJson(join(home, "runtime/active_sessions.json"));
}

// provider detection from argv — match the launcher name, not the runtime
const PROVIDERS: [string, RegExp][] = [
  ["claude", /(^|\/)claude(\.js|\.mjs|\.cjs)?$/],
  ["kimi", /(^|\/)kimi(\.js|\.mjs)?$/],
  ["codex", /(^|\/)codex(\.js|\.mjs)?$/],
  ["grok", /(^|\/)grok(\.js|\.mjs)?$/],
  ["grok-bot", /(^|\/)grok-bot(\s|$)/],
  ["gemini", /(^|\/)gemini(\.js|\.mjs)?$/],
  ["hermes", /(^|\/)(hermes|hermes_cli\.main)(\.js|\.mjs|\.py)?$/],
  // Muse ships as a mise-managed launcher (~/.local/bin/muse) that execs the
  // real CLI, so the process on the desk answers to plain "muse" either way.
  ["muse", /(^|\/)muse$/],
  // "agy" is the CLI's own short name (its mise shim resolves to the same
  // binary as "antigravity"); both launch the identical program.
  ["antigravity", /(^|\/)(antigravity|agy)$/],
  ["pi", /(^|\/)pi$/],
  // Oh My Pi, a fork of Pi with its own launcher. Its helper processes run
  // as `omp __omp_worker_*` under the session, so they are skipped as children.
  ["omp", /(^|\/)omp$/],
  // Cursor's agent ships as `cursor-agent`, both as a terminal CLI and as the
  // binary the IDE launches for its own worker.
  ["cursor", /(^|\/)cursor-agent$/],
  // mise installs the OpenCode CLI under the npm package's own binary name,
  // `opencode.exe`; the .exe suffix must not break detection, or every
  // mise-run OpenCode session is invisible on the desk.
  ["opencode", /(^|\/)opencode(\.exe)?$/],
  ["aider", /(^|\/)aider$/],
  ["copilot", /(^|\/)copilot$/],
  ["ollama", /(^|\/)ollama$/],
];
// Deliberately not "agent" or "persist": `cursor-agent agent <prompt>` is an
// explicit session start, and `persist` is a session that survives a terminal
// disconnect. Both belong on the desk.
const CURSOR_SERVICE_COMMANDS = new Set([
  "mcp", "plugin", "login", "logout", "update", "status", "whoami",
  "models", "bedrock", "about", "create-chat", "generate-rule", "rule",
  "install-shell-integration", "uninstall-shell-integration",
]);
// `worker` is NOT in that list. It reads like a service — the name says so, and
// the help calls it "a self-hosted Cloud Agent worker" — but it is the process
// that actually runs the agent when the conversation lives in the IDE rather
// than a terminal, and it is the one that writes the transcripts this collector
// reads. Excluding it means a machine driving Cursor entirely from the IDE, as
// most do, sees no Cursor session at all. It is one process bound to one
// workspace directory, with its own pid, cwd and counters, so it is an ordinary
// unattended session: a card, marked background like Claude's own.
export function cursorIsWorker(cmd: string[], environ = ""): boolean {
  if (!cmd.some(arg => arg === "worker")) return envValue(environ, "CURSOR_AGENT_WORKER_EXTENSION") === "1";
  return true;
}
const INTERPRETERS = /(^|\/)(node|nodejs|bun|deno|python[0-9.]*|uv|npx|bunx|sh|bash|zsh|fish|env)$/;
const HERMES_SERVICE_COMMANDS = /^(gateway|proxy|cron|send|webhook|slack|whatsapp|whatsapp-cloud|peer|sync|logs|dashboard|serve|desktop|mcp|peers)$/;
// Hermes's installer writes a `hermes` shim that execs
// `python3 -I -c '<bootstrap>' [args]`, so no argv token names the program
// and the launcher-name match below never fires. Recognise the bootstrap by
// the entry point it ends in and return the user's arguments after it.
export function hermesBootstrapArgs(cmd: string[]): string[] | null {
  if (!/(^|\/)python[0-9.]*$/.test(cmd[0] || "")) return null;
  const c = cmd.indexOf("-c");
  if (c < 1 || c > 3) return null;
  if (!/from hermes_cli\.main import main/.test(cmd[c + 1] || "")) return null;
  return cmd.slice(c + 2);
}
// A Hermes process whose own lease file says it hosts a live session is a
// session, whatever its subcommand: Hermes Desktop's conversations run inside
// a `hermes serve` backend started over SSH, which providerOf rightly treats
// as a service. The argv check guards against a stale lease on a reused pid.
export function hermesLeaseProvider(cmd: string[], pid: number, leases: Map<number, string>): string | null {
  if (!leases.has(pid)) return null;
  return hermesBootstrapArgs(cmd) || cmd.some(a => /hermes_cli|(^|\/)hermes$/.test(a)) ? "hermes" : null;
}
export function agentProviderOf(
  pid: number,
  cmd: string[],
  hermesByPid: Map<number, string>,
  hasGatewayChats: boolean,
): string | null {
  return providerOf(cmd)
    || hermesLeaseProvider(cmd, pid, hermesByPid)
    || (hasGatewayChats && hermesIsGateway(cmd) ? "hermes" : null);
}
export function providerOf(cmd: string[]): string | null {
  const hermesArgs = hermesBootstrapArgs(cmd);
  if (hermesArgs) {
    const sub = hermesArgs.find(a => !a.startsWith("-")) || "";
    return HERMES_SERVICE_COMMANDS.test(sub) ? null : "hermes";
  }
  // Only argv[0] identifies a program. argv[1..2] count solely when argv[0]
  // is an interpreter/launcher, otherwise `cat /tmp/claude` or
  // `vim notes/codex` becomes a phantom agent with repo scans and alerts.
  const limit = INTERPRETERS.test(cmd[0] || "") ? Math.min(cmd.length, 3) : Math.min(cmd.length, 1);
  for (let idx = 0; idx < limit; idx++) {
    const arg = cmd[idx] || "";
    for (const [name, re] of PROVIDERS) if (re.test(arg)) {
      const rest = cmd.slice(idx + 1);
      if (name === "ollama" && !(rest[0] === "run" || rest[0] === "runner")) return null; // only chats/runners, not the daemon
      // Codex app-server / mcp-server are long-lived daemons, not a desk session.
      if (name === "codex" && rest.some(a => a === "app-server" || a === "mcp-server")) return null;
      // `claude daemon run` is Claude Code's background-session supervisor. It
      // showed up as a card ("Improving Pi", cwd ~) with nothing to click.
      if (name === "claude" && rest[0] === "daemon") return null;
      // Hermes service subcommands (gateway, proxy, cron, serve, ...) are
      // daemons, not desk sessions, regardless of direct, wrapper, or `-m`
      // invocation — scan the first non-flag arg after the Hermes token.
      if (name === "hermes") {
        const sub = rest.find(a => !a.startsWith("-")) || "";
        if (HERMES_SERVICE_COMMANDS.test(sub)) return null;
      }
      // Grok Bot is Electron: the zygote/renderer/gpu/utility helpers all carry
      // the same argv[0] as the browser process, and the local-exec daemon runs
      // that binary against a script. Only the browser process owns the window
      // and is the session a human is looking at.
      if (name === "grok-bot") {
        // Electron rewrites its process title, so /proc/<pid>/cmdline can be a
        // single unsplit argv[0] holding every flag. Test the whole line.
        const line = cmd.join(" ");
        // Zygote/renderer/gpu/utility helpers share the browser process's
        // argv[0], and the local-exec daemon runs the same binary against a
        // script. Only the browser process owns the window a human looks at.
        if (/\s--type=/.test(line) || /\.(c|m)?js(\s|$)/.test(line)) return null;
      }
      // OpenCode also exposes several persistent services. Only its TUI/run
      // invocations represent a session that belongs on the desk.
      if (name === "opencode" && cmd.some(a => ["serve", "web", "acp", "mcp", "github"].includes(a))) return null;
      // One binary, a dozen subcommands, and only the agent itself is a
      // conversation. `worker` is the self-hosted Cloud Agent worker the IDE
      // starts to execute tool calls locally; the rest are one-shot management
      // commands that would flash up a card with nothing to click. Scanned
      // across argv rather than at argv[1], because the IDE puts the
      // subcommand after several flags (--api-key, --endpoint, …) — the same
      // scan opencode's serve/web/acp/mcp/github exclusion already uses.
      if (name === "cursor" && cmd.some(a => CURSOR_SERVICE_COMMANDS.has(a))) return null;
      // `agy remote-control start` and `agy mic-serve` are background
      // services (a remote-access daemon and a mic-forwarding server), not
      // an agent conversation — same shape as Codex's app-server exclusion.
      if (name === "antigravity" && cmd.some(a => a === "remote-control" || a === "mic-serve")) return null;
      return name;
    }
  }
  return null;
}
// Claude/Codex retitle the terminal on idle (✅ …). Grok leaves
// "🧠 Processing request." stuck after the turn, so title-based busy
// is a lie. Grok's real signal is systemd-inhibit "agent turn in progress".
export function titleLooksBusy(title: string): boolean {
  return /Processing|🧠|⚙|⏳|…/.test(String(title || ""));
}
export function cmdIsTurnInhibitor(cmd: string[]): boolean {
  const bin = cmd[0] || "";
  if (!/(^|\/)systemd-inhibit$/.test(bin)) return false;
  return cmd.some(a => /agent turn in progress/i.test(a));
}
function shortPath(p: string) {
  // Exact HOME or HOME + "/" only: /home/pi2/x is not inside /home/pi.
  return p === HOME ? "~" : p.startsWith(HOME + "/") ? "~" + p.slice(HOME.length) : p;
}
// Grok names session dirs after a percent-encoded cwd. A literal "%" in the
// project path makes decodeURIComponent throw, which used to abort the whole
// snapshot. Fall back to the raw directory name instead.
export function decodeProjectDir(dir: string): string {
  try { return decodeURIComponent(dir); } catch { return dir; }
}

function cleanSessionId(value: unknown): string {
  const id = String(value || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(id) ? id : "";
}
function envValue(text: string | null, key: string): string {
  if (!text) return "";
  const prefix = key + "=";
  for (const entry of text.split("\0")) if (entry.startsWith(prefix)) return entry.slice(prefix.length);
  return "";
}
function contextValue(value: unknown, limit = 80): string {
  return uiString(value, limit).replace(/\s+/g, " ").trim();
}
function contextId(value: unknown): string {
  const id = String(value || "").trim();
  return /^[A-Za-z0-9%][A-Za-z0-9_.:%-]{0,127}$/.test(id) ? id : "";
}
export type SessionHost = {
  kind: "orca" | "herdr" | "boomux" | "tmux" | "background" | "daemon";
  label: string;
  workspace?: string;
  workspaceId?: string;
  shell?: string;
  shellId?: string;
  runId?: string;
  tabId?: string;
  paneId?: string;
  session?: string;
  window?: string;
  pane?: string;
  attached?: boolean;
  // Background (daemon-hosted) sessions: the id `claude attach` takes.
  attachId?: string;
  // True when an attached client is currently showing this very pane; only
  // then does the terminal's title describe this agent.
  activePane?: boolean;
  server?: string;
  // Herdr: the session socket the agent's environment points at, so a click
  // can address the same server the agent lives in.
  socket?: string;
  // Orca: the terminal tab this agent types into. `orca terminal switch`
  // takes it directly.
  handle?: string;
  // Orca: the worktree path the tab was opened in, for the card's label only.
  worktree?: string;
  // Daemon: which supervisor started this agent, and whether that supervisor
  // ships an attach the desk can open a terminal with.
  owner?: string;
  attach?: string;
};
export const DEFAULT_HERDR_SOCKET = join(HOME, ".config/herdr/herdr.sock");
export function herdrSocketFromEnvironment(environ = ""): string {
  const socket = String(envValue(environ, "HERDR_SOCKET_PATH") || "");
  return socket.length > 0 && socket.length <= 256 && socket.startsWith("/") && socket.endsWith(".sock") && !/[\u0000-\u001f\u007f\s]/.test(socket) ? socket : "";
}
// A herdr client started without HERDR_SOCKET_PATH is on the default socket,
// which is where the agent's own environment points too. Comparing the raw
// strings made an unset client ("") never equal a session carrying the
// explicit default path, so herdrWindowFor found no window, the card said
// "no client window found", and the click did nothing. Normalise both sides.
export function herdrSocketOrDefault(socket: unknown, fallback = DEFAULT_HERDR_SOCKET): string {
  const value = String(socket || "").trim();
  return value || fallback;
}
// Extract only documented multiplexer identity variables. Never serialize or
// search the rest of /proc/<pid>/environ, which may contain credentials.
// Claude Code's background daemon runs detached sessions under a process whose
// argv[0] is literally "claude bg-pty-host" (a process title, so providerOf
// never matched it). Its child is a real, live Claude session — worth a card —
// but it has no terminal and often no owner watching it. Label it so it is
// not mistaken for a duplicate of the interactive session in the same repo.
// An agent started by a supervisor has no terminal of its own: no controlling
// tty, and stdout is a socket or a pipe owned by its parent. Measured on gus:
// the harness CLI's helper agents and no-mistakes' pipeline workers both run
// this way. There is nothing to raise and no pane to select, so the honest
// thing is to name the owner on the card instead of letting the click look
// broken. Where the owner ships its own attach, the card can use it.
export type DaemonOwner = { owner: string; label: string; attach: "no-mistakes" | "" };
export function daemonOwnerOf(cmd: string[]): DaemonOwner | null {
  const line = (cmd || []).join(" ");
  if (/(^|\/)no-mistakes(\s|$)/.test(line) && /\bdaemon\b/.test(line))
    return { owner: "no-mistakes", label: "no-mistakes pipeline", attach: "no-mistakes" };
  if (/\.harness\/(cli|runtime)\b/.test(line) || /(^|\/)harness(\s|$)/.test(line))
    return { owner: "harness", label: "harness", attach: "" };
  return null;
}
export function backgroundDaemonKind(cmd: string[]): string {
  const head = String(cmd[0] || "");
  if (/(^|\/)claude bg-pty-host$/.test(head) || (/(^|\/)claude$/.test(head) && cmd[1] === "bg-pty-host")) return "claude";
  return "";
}
export function orcaHandleFromEnvironment(environ = ""): string {
  return validOrcaHandle(envValue(environ, "ORCA_TERMINAL_HANDLE"));
}
export function sessionHostsFromEnvironment(environ = ""): SessionHost[] {
  const hosts: SessionHost[] = [];
  // Orca is resolved FIRST and suppresses the multiplexer variables below,
  // because an Orca-hosted agent inherits the terminal Orca itself was
  // launched from. Measured on this desk 2026-09-30: Orca was started from a
  // Herdr pane, so six unrelated Orca agents all carried HERDR_ENV=1 and the
  // identical HERDR_PANE_ID=w30:p1, and every one of their cards jumped to
  // that single pane instead of the agent. The inherited ids are real and
  // live, which is exactly why trusting them fails silently.
  const orcaHandle = orcaHandleFromEnvironment(environ);
  if (orcaHandle) {
    // ORCA_WORKTREE_ID is "<uuid>::<path>"; only the path is worth showing.
    const worktree = contextValue(String(envValue(environ, "ORCA_WORKTREE_ID") || "").split("::").pop() || "", 128);
    const name = worktree ? worktree.split("/").filter(Boolean).pop() || "" : "";
    hosts.push({ kind: "orca", label: "Orca" + (name ? " / " + name : ""), handle: orcaHandle, worktree });
  }
  // Only the inherited-terminal kinds are suppressed. A tmux session started
  // INSIDE an Orca tab is the agent's own and still addresses its real pane.
  const herdrPane = contextId(envValue(environ, "HERDR_PANE_ID"));
  const herdrWorkspace = contextId(envValue(environ, "HERDR_WORKSPACE_ID"));
  const herdrTab = contextId(envValue(environ, "HERDR_TAB_ID"));
  if (!orcaHandle && envValue(environ, "HERDR_ENV") === "1" && (herdrPane || herdrWorkspace || herdrTab)) {
    const parts = [herdrWorkspace, herdrTab, herdrPane].filter(Boolean);
    hosts.push({ kind: "herdr", label: "Herdr " + parts.join(" / "), workspaceId: herdrWorkspace, tabId: herdrTab, paneId: herdrPane, socket: herdrSocketFromEnvironment(environ) });
  }
  const boomuxShellId = orcaHandle ? "" : contextId(envValue(environ, "BOOMUX_SHELL_ID"));
  if (boomuxShellId) {
    const workspace = contextValue(envValue(environ, "BOOMUX_WORKSPACE"), 64);
    const shell = contextValue(envValue(environ, "BOOMUX_SHELL_NAME"), 64);
    const workspaceId = contextId(envValue(environ, "BOOMUX_WORKSPACE_ID"));
    const runId = contextId(envValue(environ, "BOOMUX_RUN_ID"));
    const friendly = [workspace, shell].filter(Boolean).join(" / ");
    hosts.push({
      kind: "boomux", label: "Boomux " + (friendly || ("shell " + boomuxShellId.slice(0, 8))),
      workspace, workspaceId, shell, shellId: boomuxShellId, runId,
    });
  }
  const tmuxPane = contextId(envValue(environ, "TMUX_PANE"));
  if (envValue(environ, "TMUX") || tmuxPane) hosts.push({ kind: "tmux", label: "tmux", paneId: tmuxPane });
  return hosts;
}

export function tmuxSocketFromEnvironment(environ = ""): string {
  const socket = String(envValue(environ, "TMUX") || "").split(",")[0];
  return socket.length > 0 && socket.length <= 256 && socket.startsWith("/") && !/[\u0000-\u001f\u007f]/.test(socket) ? socket : "";
}
export type TmuxPane = { pid: number; paneId: string; session: string; window: string; pane: string; cwd: string; active: boolean; server: string };
export type TmuxClient = { pid: number; session: string; server: string; paneId: string };
export function parseTmuxPanes(text: string, server = ""): TmuxPane[] {
  const result: TmuxPane[] = [];
  for (const line of String(text || "").split("\n").slice(0, MAX_COLLECTION_ITEMS)) {
    const [rawPid, rawPaneId, rawSession, rawWindow, rawPane, rawCwd, rawActive] = line.split("\t");
    const pid = Number(rawPid), paneId = contextId(rawPaneId), session = contextValue(rawSession, 64);
    if (!Number.isInteger(pid) || pid < 2 || !paneId || !session) continue;
    result.push({ pid, paneId, session, window: contextValue(rawWindow, 16), pane: contextValue(rawPane, 16), cwd: contextValue(rawCwd, 256), active: rawActive === "1", server });
  }
  return result;
}
export function parseTmuxClients(text: string, server = ""): TmuxClient[] {
  const result: TmuxClient[] = [];
  for (const line of String(text || "").split("\n").slice(0, MAX_COLLECTION_ITEMS)) {
    const [rawPid, rawSession, rawPane] = line.split("\t"), pid = Number(rawPid), session = contextValue(rawSession, 64);
    if (Number.isInteger(pid) && pid > 1 && session) result.push({ pid, session, server, paneId: contextId(rawPane) });
  }
  return result;
}
export function tmuxPaneForAncestors(ancestors: number[], panes: TmuxPane[], paneId = "", server = ""): TmuxPane | null {
  const candidates = server ? panes.filter(pane => pane.server === server) : panes;
  const byPid = new Map(candidates.map(pane => [pane.pid, pane]));
  for (const pid of ancestors) if (byPid.has(pid)) return byPid.get(pid)!;
  const exact = paneId ? candidates.find(pane => pane.paneId === paneId) : null;
  if (exact) return exact;
  return null;
}
// /proc/<pid>/environ was read up to three times per agent per tick (session
// ids, tmux socket, multiplexer hosts). Read once; the value is per-process.
const environCache = new Map<number, string>();
function environOf(pid: number): string {
  if (!environCache.has(pid)) environCache.set(pid, read(`/proc/${pid}/environ`) || "");
  return environCache.get(pid)!;
}
// Extract only known session identifiers. /proc/*/environ can contain secrets,
// so the collector never serializes or scans arbitrary environment values.
export function sessionIdFrom(provider: string, cmd: string[], environ = ""): string {
  const keys: Record<string, string[]> = {
    claude: ["CLAUDE_SESSION_ID"],
    codex: ["CODEX_SESSION_ID", "CODEX_THREAD_ID"],
    grok: ["GROK_SESSION_ID"],
    gemini: ["GEMINI_SESSION_ID"],
    opencode: ["OPENCODE_SESSION_ID"],
    pi: ["PI_SESSION_ID"],
  };
  for (const key of keys[provider] || []) {
    const id = cleanSessionId(envValue(environ, key));
    if (id) return id;
  }
  for (let i = 0; i < cmd.length - 1; i++) {
    const sessionFlag = ["--resume", "--session", "--session-id", "--thread-id"].includes(cmd[i]) ||
      (provider === "opencode" && cmd[i] === "-s");
    if (!sessionFlag) continue;
    const id = cleanSessionId(cmd[i + 1]);
    if (id) return id;
  }
  return "";
}
const MAX_TASK_TIDS = 256;
export function childPids(pid: number, procRoot = "/proc"): number[] {
  const listed = ls(`${procRoot}/${pid}/task`).filter(t => /^\d+$/.test(t));
  const pidStr = String(pid);
  const tids = listed.includes(pidStr)
    ? [pidStr, ...listed.filter(t => t !== pidStr)].slice(0, MAX_TASK_TIDS)
    : listed.length ? listed.slice(0, MAX_TASK_TIDS) : [pidStr];
  const seen = new Set<number>();
  for (const tid of tids) {
    const raw = read(`${procRoot}/${pid}/task/${tid}/children`) || "";
    for (const part of raw.trim().split(/\s+/)) {
      if (!part) continue;
      const child = Number(part);
      if (Number.isInteger(child) && child > 1) seen.add(child);
    }
  }
  return [...seen];
}
export function processTreeSample(pid: number, procRoot = "/proc") {
  const queue = [pid], seen = new Set<number>();
  let ticks = 0, rss = 0;
  while (queue.length) {
    const candidate = queue.shift()!;
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const stat = read(`${procRoot}/${candidate}/stat`);
    if (stat) {
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // utime + stime + cutime + cstime: keep CPU totals monotonic when children exit and get reaped.
      ticks += Number(fields[11] || 0) + Number(fields[12] || 0) + Number(fields[13] || 0) + Number(fields[14] || 0);
    }
    const statm = (read(`${procRoot}/${candidate}/statm`) || "").trim().split(/\s+/);
    rss += Number(statm[1] || 0) * 4096;
    queue.push(...childPids(candidate, procRoot));
  }
  return { ticks, rss, pids: [...seen] };
}
async function gpuMemoryByPid() {
  const result = new Map<number, number>();
  if (!Bun.which("nvidia-smi")) return result;
  const output = await run(["nvidia-smi", "--query-compute-apps=pid,used_gpu_memory", "--format=csv,noheader,nounits"], 1000);
  for (const line of output.split("\n")) {
    const parts = line.split(",").map(v => v.trim()), pid = Number(parts[0]), mib = Number(parts[1]);
    if (Number.isInteger(pid) && Number.isFinite(mib)) result.set(pid, mib * 1048576);
  }
  return result;
}
function openSessionIds(pid: number, provider: string): string[] {
  const ids = new Set<string>();
  for (const fd of ls(`/proc/${pid}/fd`)) {
    let target = "";
    try { target = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
    let match: RegExpMatchArray | null = null;
    if (provider === "codex")
      match = target.match(/\/thread-writer-locks\/([^/]+)\.lock$/) || target.match(/\/rollout-[^/]*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
    else if (provider === "claude")
      match = target.match(/\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
    else if (provider === "grok")
      // Grok keeps its own session files open under
      // sessions/<encoded-cwd>/<session-id>/. The directory name IS the id, so
      // this is the exact session, not a guess from history.
      match = target.match(/\/sessions\/[^/]+\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/[^/]+$/i);
    else if (provider === "pi" || provider === "omp")
      match = target.match(provider === "pi"
        ? /\/\.pi\/agent\/sessions\/[^/]+\/[^/]*_([0-9A-Za-z][0-9A-Za-z_-]{7,127})\.jsonl$/
        : /\/\.omp\/agent\/sessions\/[^/]+\/[^/]*_([0-9A-Za-z][0-9A-Za-z_-]{7,127})\.jsonl$/);
    const id = cleanSessionId(match?.[1]);
    if (id) ids.add(id);
  }
  return [...ids];
}
function processSessionIds(pid: number, provider: string, cmd: string[]): string[] {
  const ids = new Set<string>();
  function inspectProcess(candidate: number, candidateCmd: string[]) {
    const envOrArg = sessionIdFrom(provider, candidateCmd, environOf(candidate));
    if (envOrArg) ids.add(envOrArg);
    for (const id of openSessionIds(candidate, provider)) ids.add(id);
  }
  inspectProcess(pid, cmd);
  // Codex and similar tools pass the current ID into their command/sandbox
  // descendants. Walk only this agent's small process tree, not all of /proc.
  const queue = childPids(pid), seen = new Set<number>();
  while (queue.length) {
    const child = queue.shift()!;
    if (!child || seen.has(child)) continue;
    seen.add(child);
    inspectProcess(child, cmdByPid.get(child) || []);
    queue.push(...childPids(child));
  }
  return [...ids];
}

export function linkRecentToLive(recentEntries: any[], sessions: any[]): any[] {
  const liveBySession = new Map<string, any>();
  for (const session of sessions) {
    const ids = Array.isArray(session.sessionIds) ? session.sessionIds : [session.session];
    for (const value of ids) {
      const id = cleanProviderSessionId(session.provider, value);
      if (id) liveBySession.set(`${session.provider}\0${id}`, session);
    }
  }
  return recentEntries.map(entry => {
    const id = cleanProviderSessionId(entry.provider, entry.session);
    const live = id ? liveBySession.get(`${entry.provider}\0${id}`) : null;
    return {
      ...entry,
      live: !!live,
      window: live?.window ? { address: live.window.address, workspace: live.window.workspace } : null,
    };
  });
}

const TOPIC_STOP_WORDS = new Set([
  "able", "about", "add", "after", "again", "all", "also", "and", "any", "anything", "are", "ask", "asked", "asking", "asks", "audit", "basically", "been", "being", "build", "can", "cant", "cards", "chatgpt", "check", "claude", "codex", "could", "create", "did", "does", "doesnt", "doing", "done", "dont", "each", "even", "everything", "fable", "fix", "for", "from", "get", "give", "going", "good", "got", "gpt", "great", "had", "haiku", "hard", "has", "have", "help", "here", "how", "ill", "implement", "in", "into", "is", "isnt", "it", "its", "ive", "just", "know", "larry", "last", "let", "lets", "like", "little", "look", "made", "make", "makes", "making", "many", "maybe", "mine", "more", "most", "much", "need", "needed", "needs", "new", "nice", "not", "now", "of", "off", "okay", "on", "one", "only", "opus", "other", "our", "ours", "out", "over", "part", "past", "please", "prompt", "prompts", "real", "really", "remove", "review", "right", "screen", "see", "short", "should", "show", "some", "something", "sonnet", "still", "stuff", "summary", "sure", "take", "tell", "than", "that", "thats", "the", "their", "them", "then", "there", "theres", "these", "they", "thing", "things", "think", "this", "those", "through", "to", "too", "try", "two", "use", "used", "using", "very", "want", "wanted", "wants", "was", "way", "well", "were", "what", "when", "where", "which", "while", "who", "why", "will", "with", "wont", "work", "working", "works", "would", "yes", "you", "your", "youre", "yours"
]);

// The last dotted segment of a directory name is usually the project
// (`power.omarchy`), but for a domain or a version it is the suffix: the card
// for `ddn.nixfred.com` read "Improving Com questions how" and `lmf4.1` read
// "Improving 1 ...". Those take the first segment instead.
const NAME_SUFFIXES = new Set(["com", "dev", "io", "org", "net", "app", "ai", "co", "sh", "so", "xyz", "me", "us", "tv", "fm", "cc", "gg"]);
export function projectNameSegment(raw: string): string {
  const parts = String(raw || "").split(".").filter(Boolean);
  const last = parts.pop() || String(raw || "");
  if (parts.length && (NAME_SUFFIXES.has(last.toLowerCase()) || /^\d+$/.test(last))) return parts[0];
  return last;
}
function topicProjectLabel(session: any): string {
  const raw = String(session.project || session.cwd || "").replace(/\/$/, "").split("/").pop() || "";
  // A worktree id names nothing, so it must never become the subject of a
  // sentence about what the agent is doing.
  if (opaqueProjectName(raw)) return "";
  const clean = projectNameSegment(raw) || raw;
  return clean && clean !== "~" ? clean.replace(/[-_]+/g, " ").replace(/\b\w/g, c => c.toUpperCase()).replace(/\bAi\b/g, "AI") : "";
}

function exactSessionEntries(session: any, recentEntries: any[]): any[] {
  const ids = new Set((Array.isArray(session.sessionIds) ? session.sessionIds : [session.session])
    .map((value: any) => cleanProviderSessionId(session.provider, value)).filter(Boolean));
  if (!ids.size) return [];
  return recentEntries.filter(entry => entry.provider === session.provider && ids.has(cleanProviderSessionId(entry.provider, entry.session)))
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0)).slice(0, 5);
}

export function localSessionSummary(session: any, entries: any[]): string {
  // No prompts recorded for this session means there is nothing to summarise.
  // Inventing one produced "Improving 01M44FH4T8YW63W98ZCHT8FR2N": the default
  // verb plus the directory name, which is zero information dressed as a
  // summary. The card has a factual fallback; give it the chance to use it.
  if (!entries.length) return "";
  const text = entries.map(entry => String(entry.text || "")).join(" ").toLowerCase();
  const latest = String(entries[0]?.text || "").toLowerCase();
  const action = /\b(summar\w*|synopsis|topic)\b/.test(latest) ? "Summarizing" :
    /\b(remove\w*|simplif\w*|declutter\w*|duplicate|dont want|don't want|only)\b/.test(latest) ? "Simplifying" :
    /\b(fix\w*|bug|broken|hard to|doesnt|doesn't|issue|crash|error|scroll\w*)\b/.test(latest) ? "Fixing" :
    /\b(audit|review|check|verify|inspect)\b/.test(latest) ? "Reviewing" :
    /\b(research\w*|compare|investigat\w*|find out)\b/.test(latest) ? "Researching" :
    /\b(add|build\w*|creat\w*|implement\w*|introduc\w*|make)\b/.test(latest) ? "Building" : "Improving";
  const aliases: Record<string, string> = { session: "sessions", scrolling: "scrolling", scroll: "scrolling", scrollbar: "scrolling", card: "cards", dashboard: "dashboard" };
  const scores = new Map<string, number>();
  entries.forEach((entry, index) => {
    const weight = Math.max(1, 5 - index);
    // A slash command ("/model fable", "/fast") is the harness being driven,
    // not the work being done, and used to surface as the topic's keywords.
    if (/^\s*\/[a-z][\w:-]*(\s|$)/i.test(String(entry.text || ""))) return;
    for (const token of String(entry.text || "").toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []) {
      const word = aliases[token] || token;
      if (TOPIC_STOP_WORDS.has(word) || /^\d+$/.test(word)) continue;
      scores.set(word, (scores.get(word) || 0) + weight);
    }
  });
  const project = topicProjectLabel(session);
  const projectLower = project.toLowerCase();
  const keywords = [...scores.entries()].filter(([word]) => word !== projectLower)
    .sort((a, b) => b[1] - a[1]).slice(0, 2).map(([word]) => word);
  // Keywords are what make a topic say something. With none of them the line
  // degrades to "<verb> <project>", which the card already shows as its title.
  if (!keywords.length) return "";
  const subject = [project, ...keywords].filter(Boolean).join(" ") || "active session";
  return `${action} ${subject}`.split(/\s+/).slice(0, 7).join(" ").slice(0, 64).trim();
}

export function cleanGeneratedSummary(value: unknown): string {
  return String(value || "").replace(/[\r\n]+/g, " ").replace(/[*_#]+/g, "").replace(/^[\s"'`-]+|[\s"'`*.!,:;-]+$/g, "")
    .replace(/\s+/g, " ").split(" ").slice(0, 8).join(" ").slice(0, 72).trim();
}

// Claude Code names every session. Most names are a default (the project
// slug and two hex digits: `hypernix-98`) that says nothing, but a renamed or
// auto-titled session reads like a sentence ("Repository list sorting by
// priority"), which is a better line than the two keywords the local summary
// can scrape from the prompts when no model is available to reword them. A
// slug has no space and no capital; anything else is a title somebody (or
// Claude) wrote.
export function sessionTitleTopic(session: any): string {
  if (session?.provider !== "claude") return "";
  const name = String(session.name || "").replace(/\s+/g, " ").trim();
  if (name.length < 4 || name.length > 160 || opaqueProjectName(name)) return "";
  if (!/\s/.test(name) && name === name.toLowerCase()) return "";
  return cleanGeneratedSummary(name);
}

export function attachSessionTopics(sessions: any[], recentEntries: any[]): any[] {
  for (const session of sessions) {
    const entries = exactSessionEntries(session, recentEntries);
    session.topic = sessionTitleTopic(session) || localSessionSummary(session, entries);
    session.topicAt = entries.length ? Number(entries[0].ts || 0) : 0;
  }
  return sessions;
}
// A "zombie" is a session nobody is looking at that has not done anything for
// hours: no terminal a human could be sitting at (background, or no window and
// nothing to attach to), not busy, and its newest prompt — or its launch, if
// it never got one — older than STALE_AFTER_MS. Flagged, never auto-killed.
export const STALE_AFTER_MS = 6 * 3600_000;
export function sessionStaleness(session: any, stamp = now, options: { skipStale?: boolean } = {}): { idleSince: number; idleMs: number; unattended: boolean; stale: boolean } {
  const idleSince = Math.max(Number(session.topicAt || 0), Number(session.startedAt || 0)) || stamp;
  const idleMs = Math.max(0, stamp - idleSince);
  const hosts: any[] = Array.isArray(session.hosts) ? session.hosts : [];
  const background = hosts.some(host => host && host.kind === "background");
  // "Reachable" must mean exactly what clicking the card does. InfoModel's
  // focusHerdrPane jumps to a pane given ANY of workspace/tab/pane id, but
  // herdr was missing from this list, so every herdr-hosted session counted as
  // unattended and went stale at 6 hours — live ones included. On a desk where
  // every agent runs in herdr that is the whole session list wearing STALE.
  const herdrReachable = (host: any) => host.kind === "herdr" && !!(host.workspaceId || host.tabId || host.paneId);
  const attachable = hosts.some(host => host && (
    herdrReachable(host)
    || (host.kind === "orca" && !!host.handle)
    || (host.kind === "boomux" && host.shellId)
    || (host.kind === "background" && host.attachId)
  ));
  const unattended = background || (!session.window && !attachable);
  return { idleSince, idleMs, unattended, stale: !options.skipStale && unattended && !session.busy && idleMs >= STALE_AFTER_MS };
}
// Four sources disagree about whether an agent is working, and the order
// matters more than any of them. An agent that reports its own state is
// believed first; a transcript the agent itself wrote is believed next; a
// terminal title is the weakest and for some providers actively wrong.
export function sessionBusyState(options: {
  provider?: string;
  registryBusy?: boolean | null;
  transcriptBusy?: boolean | null;
  titleBusy?: boolean;
  turnBusy?: boolean;
}): boolean {
  // Claude Code's own registry says busy/idle outright.
  if (options.registryBusy !== null && options.registryBusy !== undefined) return !!options.registryBusy;
  // Cursor writes {"type":"turn_ended"} when a turn finishes, so its own
  // transcript settles it — and the window title belongs to the IDE, not to
  // this conversation, so it could not help anyway.
  if (options.transcriptBusy !== null && options.transcriptBusy !== undefined) return !!options.transcriptBusy;
  // Grok's title sticks on 🧠 after the turn ends, so the title is a lie and
  // only the systemd inhibitor is trustworthy.
  if (options.provider === "grok") return !!options.turnBusy;
  return !!options.titleBusy || !!options.turnBusy;
}
export function attachStaleness(sessions: any[], stamp = now, options: { skipStale?: boolean } = {}): any[] {
  for (const session of sessions) {
    const info = sessionStaleness(session, stamp, options);
    session.idleSince = info.idleSince;
    session.stale = info.stale;
  }
  return sessions;
}

// A generate call that times out must NOT be cached as if it had succeeded:
// the local fallback would be pinned against this fingerprint forever and the
// model would never be consulted again. Record a short retry backoff instead.
const TOPIC_RETRY_MS = 60_000;
// Entries written before the failure-marker fix are shape-identical to good
// ones: they hold a local fallback in `summary` as though the model had
// produced it, so they would be served forever. Require the version stamp so
// pre-fix caches are discarded on first read instead of staying poisoned.
const TOPIC_CACHE_VERSION = 2;
export function topicCacheHit(cached: any, fingerprint: string, model: string): string {
  return cached && cached.v === TOPIC_CACHE_VERSION && cached.fingerprint === fingerprint && cached.model === model
    && typeof cached.summary === "string" && cached.summary ? cached.summary : "";
}

export function topicRetryBlocked(cached: any, fingerprint: string, model: string, stamp: number): boolean {
  if (!cached || cached.v !== TOPIC_CACHE_VERSION || cached.fingerprint !== fingerprint || cached.model !== model) return false;
  const failedAt = Number(cached.failedAt || 0);
  return failedAt > 0 && stamp >= failedAt && stamp - failedAt < TOPIC_RETRY_MS;
}
// Keys are provider:sessionId. Dead sessions would accumulate forever, and an
// oversized prev-*.json silently fails to write, killing every rate stat.
export function pruneTopicCache(cache: Record<string, any>, liveKeys: Set<string>, limit = 64): Record<string, any> {
  const kept = Object.entries(cache).filter(([key]) => liveKeys.has(key));
  const rest = Object.entries(cache).filter(([key]) => !liveKeys.has(key))
    .sort((a, b) => Number(b[1]?.checkedAt || 0) - Number(a[1]?.checkedAt || 0));
  return Object.fromEntries([...kept, ...rest].slice(0, limit));
}

// Topic refinement POSTs recent prompt text to the Ollama host. That is
// fine for a model on this machine; it is silent data egress when OLLAMA_HOST
// points at a shared GPU box. Refine only against loopback unless the user
// opts in explicitly. Explicit LOAD/UNLOAD clicks are not affected.
export function ollamaHostIsLocal(hostValue: unknown): boolean {
  const raw = String(hostValue || "http://127.0.0.1:11434").trim();
  try {
    const url = new URL(raw.startsWith("http://") || raw.startsWith("https://") ? raw : "http://" + raw);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch { return false; }
}
export function topicRefinementAllowed(env = process.env): boolean {
  // Checked first, so nothing below can re-enable it. ollamaHostIsLocal() reads
  // the address, not the destination: an `ssh -L 11434:localhost:11434` forward
  // makes a remote Ollama answer on 127.0.0.1, the loopback test passes, and
  // refinement posts prompt text to another machine while believing it never
  // left this one. A forward cannot be told from a local socket by the
  // configured address, so this is an operator switch rather than a detection.
  // Scope: automatic refinement only. Explicit LOAD/UNLOAD in ollama-control.ts
  // still reaches /api/generate, but with an empty prompt to set keep_alive —
  // model residency, not session text.
  if (env.INFOMARCHY_SKIP_REFINEMENT === "1") return false;
  return env.INFOMARCHY_ALLOW_REMOTE_OLLAMA === "1" || ollamaHostIsLocal(env.OLLAMA_HOST);
}
// Topic refinement is asked for in the background and never waited for. A
// snapshot used to block on the local model: every poll that found a session
// with new prompts held the whole desk on /api/generate for up to the request
// timeout, and a slow or wedged Ollama turned that into a frozen desk. Measured
// on gus, with the loaded model not answering: roughly every third poll took
// 6.6-8 s instead of 0.7 s at the same CPU, because the process was only
// waiting, and the desk drew nothing new for that long. The local summary is
// already on the card, so the model's rewording is an upgrade and nothing
// waits for it: this run plans the work, hands it to a detached worker
// (`collector.ts --refine-topics`) and moves on. The worker writes
// topics.json, which every instance reads, so the next poll shows the result,
// and the wallpaper and the overlay no longer each pay for the same call.
const TOPICS_FILE = "topics.json";
const TOPICS_LOCK = "topics.lock";
// Nobody waits on the worker, and a shared Ollama (another app chatting at 5-25 s a
// call) queues a reword behind it, so give it room before calling it a failure.
const TOPIC_WORKER_TIMEOUT_MS = 30_000;
const TOPIC_WORKER_MAX_MS = 90_000;
const MAX_TOPIC_REQUESTS = 6;
export type TopicJob = { key: string; fingerprint: string; model: string; prompt: string };

export function parseTopicCache(text: string | null): Record<string, any> {
  const parsed = parseJsonBounded(text || "", 4096, 4);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const cache: Record<string, any> = {};
  for (const [key, entry] of Object.entries(parsed).slice(0, 128))
    if (entry && typeof entry === "object" && (entry as any).v === TOPIC_CACHE_VERSION) cache[key] = entry;
  return cache;
}

const TOPIC_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
function topicPrompt(session: any, entries: any[]): string {
  const raw = "Summarize the current work as a specific 3-7 word gerund phrase. Do not quote a request. No punctuation or preamble.\nProject: " +
    topicProjectLabel(session) + "\nRecent requests:\n" + entries.map(entry => "- " + String(entry.text || "").replace(TOPIC_CONTROL_CHARS, "").slice(0, 320)).join("\n");
  return raw.replace(TOPIC_CONTROL_CHARS, "");
}

// Applies every cached rewording to its session and returns what is still
// missing. Pure apart from `session.topic`, so it is testable without a model.
export function planTopicJobs(sessions: any[], recentEntries: any[], cache: Record<string, any>, model: string, stamp: number): TopicJob[] {
  const jobs: TopicJob[] = [];
  if (!model) return jobs;
  for (const session of sessions) {
    const entries = exactSessionEntries(session, recentEntries);
    if (!entries.length) continue;
    const ids = (session.sessionIds || []).map((value: any) => cleanProviderSessionId(session.provider, value)).filter(Boolean);
    const key = `${session.provider}:${ids[0] || session.pid}`;
    const fingerprint = String(Bun.hash(JSON.stringify(entries.map(entry => [entry.ts, entry.text]))));
    const cached = cache[key];
    const hit = topicCacheHit(cached, fingerprint, model);
    if (hit) { session.topic = hit; continue; }
    if (topicRetryBlocked(cached, fingerprint, model, stamp)) continue;
    // Never queue an unbounded number of generate requests at one local model.
    if (jobs.length >= MAX_TOPIC_REQUESTS) continue;
    jobs.push({ key, fingerprint, model, prompt: topicPrompt(session, entries) });
  }
  return jobs;
}

// The worker takes its work from its parent over stdin, so it is validated like
// any other input: bounded count, bounded strings, no control characters.
export function parseTopicJobs(text: string): TopicJob[] {
  const parsed = parseJsonBounded(String(text || ""), 256, 4);
  if (!Array.isArray(parsed)) return [];
  const jobs: TopicJob[] = [];
  const plain = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
  for (const item of parsed.slice(0, MAX_TOPIC_REQUESTS)) {
    if (!item || typeof item !== "object") continue;
    const { key, fingerprint, model, prompt } = item as any;
    if (!plain(key, 280) || !plain(fingerprint, 40) || !plain(model, 128) || !plain(prompt, 6000)) continue;
    jobs.push({ key, fingerprint, model, prompt });
  }
  return jobs;
}

export const TOPIC_CLAIM_GRACE_MS = 10_000;
export function topicWorkerAlive(lock: any, stamp: number, isAlive: (pid: number) => boolean): boolean {
  const pid = typeof lock?.pid === "number" ? lock.pid : NaN;
  const at = typeof lock?.at === "number" ? lock.at : NaN;
  if (!Number.isFinite(at) || at <= 0 || stamp < at - 1000) return false;
  if (pid === 0) return stamp - at < TOPIC_CLAIM_GRACE_MS;
  return Number.isInteger(pid) && pid > 1 && stamp - at < TOPIC_WORKER_MAX_MS + 5000 && isAlive(pid);
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === "EPERM"; }
}
function readLockWithStat(path: string): { dev: number; ino: number; lock: any } | null {
  let before;
  try { before = lstatSync(path); } catch { return null; }
  if (before.isSymbolicLink()) return { dev: before.dev, ino: before.ino, lock: null };
  if (!before.isFile()) return null;
  const text = readRegularFileLimited(path, 512);
  let after;
  try { after = lstatSync(path); } catch { return null; }
  if (after.dev !== before.dev || after.ino !== before.ino) return null;
  return { dev: before.dev, ino: before.ino, lock: parseJsonBounded(text || "", 16, 2) };
}
function unlinkIfSameInode(path: string, expectedDev: number, expectedIno: number): boolean {
  try {
    const st = lstatSync(path);
    if (st.dev !== expectedDev || st.ino !== expectedIno) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
}
function releaseWorkerLock(path: string, expectedPid: number): void {
  const info = readLockWithStat(path);
  if (!info || Number(info.lock?.pid) !== expectedPid) return;
  unlinkIfSameInode(path, info.dev, info.ino);
}
// Atomically claims a worker lock without exposing an empty file window: write
// the JSON claim payload into a private tmp file first, fsync it, then linkSync
// it into place. Before unlinking a stale lock, verify its dev/ino before and
// after reading so two racing polls cannot unlink each other's fresh claim.
export function claimWorkerLock(
  directory: string,
  name: string,
  isAlive: (lock: any, stamp: number) => boolean,
  clock: () => number = () => Date.now(),
): { claimed: boolean; stamp: number; release: () => void } {
  const noop = () => {};
  if (!/^[A-Za-z0-9_.-]{1,96}$/.test(name) || !ensurePrivateStateDir(directory)) return { claimed: false, stamp: 0, release: noop };
  const lockPath = join(directory, name);
  const tmp = join(directory, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  const stamp = clock();
  let fd = -1, tmpDev = 0, tmpIno = 0;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const data = Buffer.from(JSON.stringify({ pid: 0, at: stamp }), "utf8");
    let offset = 0;
    while (offset < data.byteLength) offset += writeSync(fd, data, offset, data.byteLength - offset);
    fsyncSync(fd);
    const st = fstatSync(fd);
    tmpDev = st.dev; tmpIno = st.ino;
    closeSync(fd); fd = -1;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(tmp, lockPath);
        return { claimed: true, stamp, release: () => { unlinkIfSameInode(lockPath, tmpDev, tmpIno); } };
      } catch (error: any) {
        if (error?.code !== "EEXIST") return { claimed: false, stamp: 0, release: noop };
        const existing = readLockWithStat(lockPath);
        if (!existing) continue;
        if (isAlive(existing.lock, clock())) return { claimed: false, stamp: 0, release: noop };
        unlinkIfSameInode(lockPath, existing.dev, existing.ino);
      }
    }
    return { claimed: false, stamp: 0, release: noop };
  } catch { return { claimed: false, stamp: 0, release: noop }; }
  finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
    try { unlinkSync(tmp); } catch {}
  }
}

// Runs the jobs one at a time (one local model, one request) and saves after
// each, so a partial batch still shows up on the next poll. The first failure
// means the model is slow or wedged: the rest are stamped failed without being
// asked, so a sick Ollama costs one timeout per backoff window, not six.
export async function runTopicJobs(jobs: TopicJob[], io: {
  generate: (job: TopicJob) => Promise<string>;
  load: () => Record<string, any>;
  save: (cache: Record<string, any>) => void;
  clock: () => number;
}): Promise<{ generated: number; failed: number; skipped: number }> {
  const result = { generated: 0, failed: 0, skipped: 0 };
  let broken = false;
  for (const job of jobs) {
    const cache = io.load();
    // Another worker (the other desk's) may have finished this one already.
    if (topicCacheHit(cache[job.key], job.fingerprint, job.model)) { result.skipped++; continue; }
    const summary = broken ? "" : await io.generate(job);
    const stamp = io.clock();
    if (summary) { cache[job.key] = { v: TOPIC_CACHE_VERSION, fingerprint: job.fingerprint, model: job.model, summary, checkedAt: stamp }; result.generated++; }
    else { broken = true; cache[job.key] = { v: TOPIC_CACHE_VERSION, fingerprint: job.fingerprint, model: job.model, failedAt: stamp, checkedAt: stamp }; result.failed++; }
    io.save(pruneTopicCache(cache, new Set(jobs.map(item => item.key))));
  }
  return result;
}

async function generateTopic(base: string, job: TopicJob): Promise<string> {
  try {
    const response = await fetch(base + "/api/generate", {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(TOPIC_WORKER_TIMEOUT_MS),
      body: JSON.stringify({ model: job.model, prompt: job.prompt, stream: false, options: { temperature: 0.1, num_predict: 20 } }),
    });
    const text = response.ok ? await boundedStream(response.body, 64 * 1024) : null;
    const payload = text === null ? null : parseJsonBounded(text, 256, 6);
    return payload && typeof payload === "object" ? cleanGeneratedSummary(payload.response) : "";
  } catch { return ""; }
}

async function startTopicWorker(jobs: TopicJob[]): Promise<void> {
  const claim = claimWorkerLock(STATE_DIR, TOPICS_LOCK, (lock, stamp) => topicWorkerAlive(lock, stamp, processAlive));
  if (!claim.claimed) return;
  try {
    // Detached with stdout and stderr on /dev/null: the worker outlives this
    // process and must never hold the pipe the shell is reading our frame from.
    const child = Bun.spawn([process.execPath, import.meta.path, "--refine-topics"], { stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true });
    // Written before the jobs are handed over: the worker cannot start until
    // its stdin closes, so it can never finish ahead of its own lock.
    writePrivateStateFile(STATE_DIR, TOPICS_LOCK, JSON.stringify({ pid: child.pid, at: Date.now() }));
    child.stdin.write(JSON.stringify(jobs));
    await child.stdin.end();
    child.unref();
  } catch { claim.release(); }
}

async function topicWorkerMain(): Promise<void> {
  const unlock = () => releaseWorkerLock(join(STATE_DIR, TOPICS_LOCK), process.pid);
  try {
    // Checked again here: the environment this worker inherited is the one that
    // decides whether prompt text may leave for this Ollama host.
    if (!topicRefinementAllowed()) return;
    const jobs = parseTopicJobs(await boundedStream(Bun.stdin.stream(), 128 * 1024) || "");
    if (!jobs.length) return;
    const host = process.env.OLLAMA_HOST || "http://127.0.0.1:11434";
    const base = host.startsWith("http") ? host : "http://" + host;
    const killer = setTimeout(() => { unlock(); process.exit(0); }, TOPIC_WORKER_MAX_MS);
    try {
      await runTopicJobs(jobs, {
        generate: job => generateTopic(base, job),
        load: () => parseTopicCache(readRegularFileLimited(join(STATE_DIR, TOPICS_FILE), 256 * 1024)),
        save: cache => { try { writePrivateStateFile(STATE_DIR, TOPICS_FILE, JSON.stringify(cache)); } catch {} },
        clock: () => Date.now(),
      });
    } finally {
      clearTimeout(killer);
    }
  } finally {
    unlock();
  }
}

async function refineSessionTopics(sessions: any[], recentEntries: any[], ollama: any): Promise<void> {
  const model = topicRefinementAllowed() ? String((ollama.loaded || [])[0]?.name || "") : "";
  if (!model) return;
  const cache = parseTopicCache(readRegularFileLimited(join(STATE_DIR, TOPICS_FILE), 256 * 1024));
  const jobs = planTopicJobs(sessions, recentEntries, cache, model, Date.now());
  if (jobs.length) await startTopicWorker(jobs);
}

export function inferSessionIdsFromRecent(sessions: any[], recentEntries: any[]): void {
  const unresolvedByKey = new Map<string, any[]>();
  const liveByKey = new Map<string, number>();
  const owned = new Set<string>();
  for (const session of sessions) {
    const key = `${session.provider}\0${session.cwd}`;
    liveByKey.set(key, (liveByKey.get(key) || 0) + 1);
    for (const id of session.sessionIds || []) { const clean = cleanProviderSessionId(session.provider, id); if (clean) owned.add(`${session.provider}\0${clean}`); }
    if ((session.sessionIds || []).length || !session.cwd || session.cwd === "/") continue;
    const group = unresolvedByKey.get(key) || [];
    group.push(session);
    unresolvedByKey.set(key, group);
  }
  for (const [key, group] of unresolvedByKey) {
    // Two live agents in the same provider/project are indistinguishable from
    // history alone — including one that already resolved its own id, whose
    // prompts would otherwise be handed to its neighbour. Refuse to guess.
    if (group.length !== 1 || (liveByKey.get(key) || 0) !== 1) continue;
    const session = group[0];
    // recent is newest-first, so a plain find() returned the NEWEST prompt in
    // the project — which can belong to a later session that already exited.
    // Take the prompt closest after launch, and only within a short window.
    const startedAt = Number(session.startedAt || 0);
    let candidate: any = null;
    for (const entry of recentEntries) {
      const entryId = cleanProviderSessionId(entry.provider, entry.session);
      if (`${entry.provider}\0${entry.project}` !== key || !entryId) continue;
      if (owned.has(`${entry.provider}\0${entryId}`)) continue;
      const ts = Number(entry.ts || 0);
      if (ts < startedAt - 5000 || ts > startedAt + 30 * 60_000) continue;
      if (!candidate || ts < Number(candidate.ts || 0)) candidate = entry;
    }
    const id = cleanProviderSessionId(session.provider, candidate?.session);
    if (!id) continue;
    session.session = id;
    session.sessionIds = [id];
  }
}

// `origin` is the repository's remote URL as the git worker last read it. A poll
// does not run git, so a repository the worker has not reached yet has no
// origin (undefined): keep what was there and do not stamp it as checked, or the
// real answer would wait out the whole ten-minute TTL after the cache arrives.
async function githubCiState(cwd: string, origin: string | undefined): Promise<any> {
  const previous = prev.ciByRepo && typeof prev.ciByRepo === "object" ? prev.ciByRepo[cwd] : null;
  const checkedAt = Number(previous?.checkedAt || 0);
  if (checkedAt > 0 && now >= checkedAt && now - checkedAt < 10 * 60 * 1000) {
    currentCiByRepo[cwd] = previous;
    return previous;
  }
  if (!githubFetchEnabled() || !Bun.which("gh")) {
    const unavailable = previous ? { ...previous, checkedAt: now, stale: true } : { state: "unavailable", checkedAt: now };
    currentCiByRepo[cwd] = unavailable;
    return unavailable;
  }
  if (origin === undefined) {
    if (previous) currentCiByRepo[cwd] = previous;
    return previous || { state: "unavailable", checkedAt: now };
  }
  const repo = githubRepoFromRemote(origin);
  if (!repo) {
    const unavailable = previous ? { ...previous, checkedAt: now, stale: true } : { state: "unavailable", checkedAt: now };
    currentCiByRepo[cwd] = unavailable;
    return unavailable;
  }
  const output = await run(["gh", "run", "list", "--repo", repo, "--limit", "1", "--json", "status,conclusion,name,headSha,updatedAt"], 1800);
  const rows = parseJsonBounded(output, 256, 10);
  const latest = Array.isArray(rows) && rows.length && rows[0] && typeof rows[0] === "object" ? rows[0] : null;
  const state = String(latest?.conclusion || latest?.status || "").toLowerCase();
  const result = latest && /^[a-z_]+$/.test(state) ? {
    state,
    name: uiString(latest.name, 80),
    headSha: /^[0-9a-f]{7,64}$/i.test(String(latest.headSha || "")) ? String(latest.headSha) : "",
    updatedAt: uiString(latest.updatedAt, 40),
    checkedAt: now,
    stale: false,
  } : previous ? { ...previous, checkedAt: now, stale: true } : { state: "unavailable", checkedAt: now };
  currentCiByRepo[cwd] = result;
  return result;
}

// The repository a directory belongs to, found the way git finds it: the
// nearest ancestor holding a `.git` (a directory, or the file a worktree and a
// submodule keep), taken from the real path because git reports the physical
// one. That is `git rev-parse --show-toplevel` for these layouts without a
// process, and the answer is only used when `git status` proved it is a repo.
export function repoRootFromFs(cwd: string, has: (path: string) => boolean = existsSync): string {
  let dir: string;
  try { dir = realpathSync(cwd); } catch { return ""; }
  for (let depth = 0; depth < 64; depth++) {
    if (has(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return "";
    dir = parent;
  }
  return "";
}
// A commit never changes, so its summary is kept by hash instead of asking git
// for the same line again. Lives in the shared git cache (git-cache.ts).
export function commitCacheEntry(value: any, oid: string): any {
  return value && typeof value === "object" && value.hash === oid && typeof value.short === "string" && Number.isFinite(value.committedAt) && typeof value.subject === "string" ? value : null;
}

// ------------------------------------------------------------------ git state
// A poll NEVER runs git. It reads the shared cache (git-state.json), serves what
// is there, and asks one detached worker (--refresh-git) to refresh whatever is
// stale. git-cache.ts has the whole reason; the short version is that `git
// status` over NFS costs thousands of round trips, so running it every four
// seconds under a 900 ms budget meant starting and killing it forever.
const GIT_FILE = "git-state.json";
const GIT_LOCK = "git-refresh.lock";
function loadGitCache(): GitCache {
  return parseGitCache(readRegularFileLimited(join(STATE_DIR, GIT_FILE), 1024 * 1024), text => parseJsonBounded(text, 60_000, 8));
}
function saveGitCache(cache: GitCache): void {
  try { writePrivateStateFile(STATE_DIR, GIT_FILE, JSON.stringify(pruneGitCache(cache, Date.now()))); } catch {}
}

// Refreshes one directory. Runs in the worker only. One `git status` already
// says whether this is a repository, its branch, its HEAD and what changed, so
// it goes first and everything else is conditional: the numstat only when a
// tracked file changed (untracked files are not in `git diff HEAD`), the commit
// line only for a HEAD not seen before, the remote only when it was never read
// or is an hour old. On a network filesystem the status skips the untracked
// walk and submodules (`-uno --ignore-submodules`): those are the readdir and
// recursion that cost the most there, so a repository on NFS shows its tracked
// changes but not its untracked files. GIT_OPTIONAL_LOCKS=0 (observationalGitEnv)
// already stops status writing a refreshed index back over the mount.
export async function refreshGitRepo(cwd: string, previous: GitEntry | undefined, commits: Record<string, any>, at = Date.now()): Promise<GitEntry> {
  const base: GitEntry = previous ? { ...previous } : emptyGitEntry();
  const root = repoRootFromFs(cwd);
  // Not inside a repository: nothing to ask git, and nothing to ask again soon.
  if (!root) return { ...emptyGitEntry(), fetchedAt: at };
  const location = locateGit(root);
  // The directory has a `.git` but it is not a repository (an empty shell): same as
  // no repository, no git, and not asked again soon.
  if (!location) return { ...emptyGitEntry(), fetchedAt: at };
  const net = networkFs(root);
  const located = { root, ...location, net };
  // Taken before git runs: a commit that lands while a slow status is running
  // leaves this stamp behind the repository, so the next poll refreshes again
  // instead of trusting a status that predates it.
  const stamp = gitStamp(location);
  const started = performance.now();
  const budget = net ? GIT_STATUS_TIMEOUT_NET_MS : GIT_STATUS_TIMEOUT_LOCAL_MS;
  const status = await observationalGit(cwd, ["status", "--porcelain=v2", "--branch", ...(net ? ["-uno", "--ignore-submodules"] : [])], budget);
  // A repository always prints its branch header, so nothing at all means the
  // status timed out or failed. Keep the last good answer, remember the failure
  // and let the backoff keep this repository from being asked again at once.
  if (!status.trim()) return { ...base, ...located, failedAt: at, failures: Math.min(32, (base.failures || 0) + 1) };
  const parsed = parseGitStatus(status);
  const oid = statusHeadOid(status);
  const known = oid ? commitCacheEntry(commits[oid], oid) : null;
  const askOrigin = base.origin === undefined || at - base.originAt > GIT_ORIGIN_RECHECK_MS;
  const [diff, commitLine, originOut] = await Promise.all([
    parsed && parsed.dirty > parsed.untracked ? observationalGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "HEAD", "--"], budget) : Promise.resolve(""),
    known ? Promise.resolve("") : observationalGit(cwd, ["log", "-1", "--format=%H%x09%h%x09%ct%x09%s"], budget),
    askOrigin ? observationalGit(cwd, ["remote", "get-url", "origin"], budget) : Promise.resolve(null),
  ]);
  const origin = originOut === null ? (base.origin ?? "") : originOut.trim();
  const commit = known ? { hash: known.hash, short: known.short, committedAt: known.committedAt, subject: known.subject } : parseCommitSummary(commitLine);
  if (commit && commit.hash) commits[commit.hash] = commit;
  const stats = parseDiffNumstat(diff);
  // Status and numstat cannot tell one edit from another edit of the same
  // size; fold in the mtimes of the reported paths so "seen" tracks content.
  const stamps = (parsed?.files || []).slice(0, 12).map(file => { try { return lstatSync(join(root, file)).mtimeMs; } catch { return 0; } });
  const fingerprint = String(Bun.hash(JSON.stringify([commit?.hash || "", status, diff, stamps])));
  return {
    ...base, ...located, stamp, fetchedAt: at, failedAt: 0, failures: 0, ms: Math.round(performance.now() - started),
    origin, originAt: originOut === null ? base.originAt : at,
    // Only used, and only asked for, when the directory name is an opaque id:
    // a worktree shares its config with the repo it came from.
    remoteName: opaqueProjectName(basename(cwd)) ? repoNameFromRemote(origin) : "",
    state: parsed,
    changes: parsed || commit ? {
      fingerprint,
      count: parsed?.dirty || 0,
      staged: parsed?.staged || 0,
      untracked: parsed?.untracked || 0,
      files: parsed?.files || [],
      testFiles: (parsed?.files || []).filter(file => /(^|\/)(test|tests|spec|specs)(\/|\.)|\.(test|spec)\./i.test(file)).length,
      additions: stats.additions,
      deletions: stats.deletions,
      head: commit?.hash || "",
      headShort: commit?.short || "",
      commitSubject: commit?.subject || "",
      committedAt: commit?.committedAt || 0,
    } : null,
  };
}

// Claimed atomically via linkSync from a populated private tmp file so two
// polls landing in the same instant (wallpaper + overlay) cannot both start a
// worker or see a zero-byte lock. A claim with pid 0 is a worker still being
// started (gitWorkerAlive treats it as alive for GIT_CLAIM_GRACE_MS).
function claimGitWorker() {
  return claimWorkerLock(STATE_DIR, GIT_LOCK, (lock, stamp) => gitWorkerAlive(lock, stamp, processAlive));
}
async function startGitWorker(wanted: string[]): Promise<void> {
  // INFOMARCHY_SKIP_GIT_REFRESH=1 never starts the worker (the same kind of switch
  // as INFOMARCHY_SKIP_GITHUB). Fixture runs of this collector still see every
  // real agent on the machine, and must not go and run git in their checkouts.
  if (process.env.INFOMARCHY_SKIP_GIT_REFRESH === "1") return;
  const claim = claimGitWorker();
  if (!claim.claimed) return;
  try {
    // Detached with stdout and stderr on /dev/null, like the topic worker: it
    // outlives this poll and must never hold the pipe the shell reads from.
    const child = Bun.spawn([process.execPath, import.meta.path, "--refresh-git"], { stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true });
    writePrivateStateFile(STATE_DIR, GIT_LOCK, JSON.stringify({ pid: child.pid, at: Date.now() }));
    child.stdin.write(JSON.stringify(wanted));
    await child.stdin.end();
    child.unref();
  } catch { claim.release(); }
}

// The worker: one process, bounded lifetime, saves after every repository so a
// partial pass still shows up on the next poll. A network repository is served
// one git at a time; local ones two at a time (GIT_CAP_*), and each lane runs
// its repositories in order, so a slow one delays the ones behind it in its own
// lane and nobody else's.
export async function runGitRefresh(wanted: string[], io: {
  load: () => GitCache; save: (cache: GitCache) => void; clock: () => number;
  refresh: (cwd: string, previous: GitEntry | undefined, commits: Record<string, any>, at: number) => Promise<GitEntry>;
  isNetwork: (cwd: string) => boolean;
  // No new repository is started after this (ms epoch). The worker ends between
  // repositories instead of being killed in the middle of one, and what it did
  // not reach is still stale for the next worker.
  deadline?: number;
}): Promise<string[]> {
  const cache = io.load();
  // Another worker (the other desk's) may have finished some of these already.
  const due = planGitRefresh(wanted, cache, io.clock());
  const done: string[] = [];
  const one = async (cwd: string) => {
    if (io.deadline !== undefined && io.clock() >= io.deadline) return;
    cache.repos[cwd] = await io.refresh(cwd, cache.repos[cwd], cache.commits, io.clock());
    done.push(cwd);
    io.save(cache);
  };
  await Promise.all([
    runPool(due.filter(cwd => io.isNetwork(cwd)), GIT_CAP_NET, one),
    runPool(due.filter(cwd => !io.isNetwork(cwd)), GIT_CAP_LOCAL, one),
  ]);
  return done;
}
async function gitWorkerMain(): Promise<void> {
  const wanted = parseGitWant(await boundedStream(Bun.stdin.stream(), 64 * 1024));
  const began = Date.now();
  const unlock = () => releaseWorkerLock(join(STATE_DIR, GIT_LOCK), process.pid);
  // The hard stop, for a git stuck past its own timeout. It frees the lock first
  // so the next poll can start a fresh worker at once.
  const killer = setTimeout(() => { unlock(); process.exit(0); }, GIT_WORKER_MAX_MS);
  try {
    if (wanted.length) await runGitRefresh(wanted, {
      load: loadGitCache, save: saveGitCache, clock: () => Date.now(), refresh: refreshGitRepo, isNetwork: networkFs,
      deadline: began + GIT_WORKER_MAX_MS - GIT_WORKER_WIND_DOWN_MS,
    });
  } finally { clearTimeout(killer); unlock(); }
}

function processAncestors(pid: number): number[] {
  const result: number[] = [], seen = new Set<number>();
  let current = info(pid);
  while (current && current.pid > 1 && !seen.has(current.pid)) {
    seen.add(current.pid); result.push(current.pid); current = info(current.ppid);
  }
  return result;
}
// A window class names the app that owns it, so it is the check that keeps a
// descendant search honest: an agent's own GUI answers to the provider's name,
// a browser it happened to launch does not.
export function windowMatchesProvider(window: any, provider: string): boolean {
  const name = String(provider || "").toLowerCase();
  if (!name) return false;
  const cls = String(window?.class || "").toLowerCase();
  return !!cls && (cls === name || cls.startsWith(name + ".") || cls.startsWith(name + "-"));
}
function windowForProcess(pid: number, winByPid: Map<number, any>, provider = ""): any {
  for (const ancestor of processAncestors(pid)) if (winByPid.has(ancestor)) return winByPid.get(ancestor);
  // Nothing above. An app like Hermes is a launcher that spawns its own
  // Electron process, so the window is BELOW the agent, not above it. Only a
  // window whose class answers to the provider's own name counts, or a
  // terminal agent that opened a browser would be handed the browser.
  if (!provider) return null;
  const queue = childPids(pid), seen = new Set<number>();
  while (queue.length && seen.size < MAX_COLLECTION_ITEMS) {
    const child = queue.shift()!;
    if (!child || seen.has(child)) continue;
    seen.add(child);
    const window = winByPid.get(child);
    if (window && windowMatchesProvider(window, provider)) return window;
    queue.push(...childPids(child));
  }
  return null;
}
export function sessionPresentation(window: any, cmd: string[]): { window: any; args: string } {
  const argv = (cmd || []).slice(1, 4);
  const sanitizedArgs: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = String(argv[index] || "");
    const assignedCredential = arg.match(/^(--(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|password|passwd|secret))=/i);
    if (assignedCredential) {
      sanitizedArgs.push(`${assignedCredential[1]}=[redacted]`);
      continue;
    }
    sanitizedArgs.push(safePrompt(arg));
    if (/^--(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|password|passwd|secret)$/i.test(arg) && index + 1 < argv.length) {
      sanitizedArgs.push("[redacted]");
      index++;
    }
  }
  return {
    window: window ? {
      address: window.address,
      title: safePrompt(window.title),
      class: uiString(window.class, 128),
      workspace: window.workspace?.id ?? null,
    } : null,
    args: sanitizedArgs.join(" ").slice(0, 60),
  };
}
// An agent inside Herdr descends from `herdr server` (a daemon under
// systemd), never from the terminal showing it. The terminal belongs to a
// `herdr` CLIENT process. Find those clients, resolve each to its Hyprland
// window, and remember which session socket it is attached to.
export type HerdrClient = { pid: number; socket: string; window: any };
export function herdrClientPids(commands: Map<number, string[]>): number[] {
  const result: number[] = [];
  for (const [pid, cmd] of commands) {
    if (!/(^|\/)herdr$/.test(cmd[0] || "")) continue;
    if (["server", "api", "status", "update", "completion", "config", "channel"].includes(cmd[1] || "")) continue;
    result.push(pid);
  }
  return result.slice(0, 32);
}
export function herdrWindowFor(host: SessionHost, clients: HerdrClient[], fallback = DEFAULT_HERDR_SOCKET): any {
  const socket = herdrSocketOrDefault(host.socket, fallback);
  const match = clients.find(client => client.window && herdrSocketOrDefault(client.socket, fallback) === socket);
  return match ? match.window : null;
}
// `claude agents --json` is Claude Code's own registry of every running
// session on this machine: pid → session id, kind (interactive | background),
// display name, live status. It replaces heuristics for Claude and makes a
// background session reachable (`claude attach <id>`). Measured 2026-09-05:
// ~250 ms with or without a daemon, and it never starts one (the daemon runs
// only while a background session is a client), so it is safe every tick.
export type ClaudeAgent = { pid: number; sessionId: string; jobId: string; kind: string; name: string; status: string; state: string; cwd: string };
export function parseClaudeAgents(text: string): Map<number, ClaudeAgent> {
  const result = new Map<number, ClaudeAgent>();
  const parsed = parseJsonBounded(String(text || ""), 5000, 8);
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.agents) ? parsed.agents : Array.isArray(parsed?.sessions) ? parsed.sessions : [];
  for (const item of items.slice(0, 128)) {
    if (!item || typeof item !== "object") continue;
    const pid = Number(item.pid);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    result.set(pid, {
      pid,
      sessionId: cleanSessionId(item.sessionId ?? item.session_id ?? item.id),
      // `claude attach|stop` take the SHORT job id ("2f866b35"), not the full
      // session uuid — verified live: the uuid answers "No job matching".
      jobId: cleanSessionId(item.id) || cleanSessionId(item.sessionId ?? item.session_id),
      kind: uiString(item.kind, 24).toLowerCase(),
      name: uiString(item.name, 80),
      status: uiString(item.status, 24).toLowerCase(),
      state: uiString(item.state, 24).toLowerCase(),
      cwd: uiString(item.cwd, 512),
    });
  }
  return result;
}
async function claudeAgents(): Promise<Map<number, ClaudeAgent>> {
  if (!Bun.which("claude")) return new Map();
  return parseClaudeAgents(await run(["claude", "agents", "--json"], 2000));
}
// Boomux (best effort — documented behaviour, not observed live here): the
// daemon owns each shell's pty, so the agent descends from `boomux daemon run`
// and never from the terminal. A native terminal attaches through a Boomux
// client process carrying the shell id; failing that, Boomux titles the
// window after the shell, so a terminal whose title contains the exact shell
// name is the second-best guess. Nothing is guessed when neither matches.
const BOOMUX_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,63}$/;
export type BoomuxClient = { pid: number; shellId: string; window: any };
export function boomuxClientShellId(cmd: string[], environ = ""): string {
  if (!/(^|\/)boomux$/.test(cmd[0] || "")) return "";
  if (["daemon", "web", "setup", "doctor", "update", "capabilities", "list", "shells", "node", "integration", "read", "events"].includes(cmd[1] || "")) return "";
  const fromEnv = String(envValue(environ, "BOOMUX_SHELL_ID") || "");
  if (BOOMUX_ID.test(fromEnv)) return fromEnv;
  // Observed live (1.9.7): the terminal side is `boomux __attach <shell-id> --restart-exited`.
  for (let i = 1; i < cmd.length; i++) {
    if (["open", "attach", "__attach", "--shell-id", "--shell"].includes(cmd[i - 1]) && BOOMUX_ID.test(cmd[i] || "")) return cmd[i];
  }
  return "";
}
export function boomuxWindowFor(host: SessionHost, clients: BoomuxClient[], hyprClients: any[]): any {
  const shellId = String(host.shellId || "");
  const direct = shellId ? clients.find(client => client.shellId === shellId && client.window) : null;
  if (direct) return direct.window;
  // Observed live: Boomux titles its terminal "boomux:shell:<node-id>:<shell-id> | <workspace> - <name>".
  if (shellId) {
    const marker = ":" + shellId;
    const exact = hyprClients.filter(client => client && typeof client.title === "string" && client.title.startsWith("boomux:shell:") && client.title.split(" ")[0].endsWith(marker));
    if (exact.length === 1) return exact[0];
  }
  const name = String(host.shell || "").trim();
  if (name.length < 3) return null;
  const titled = hyprClients.filter(client => client && typeof client.title === "string" &&
    new RegExp("(^|[\\s:·\\-\\[(])" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([\\s:·\\-\\])]|$)").test(client.title));
  return titled.length === 1 ? titled[0] : null;
}
function boomuxState(winByPid: Map<number, any>): BoomuxClient[] {
  const result: BoomuxClient[] = [];
  for (const [pid, cmd] of cmdByPid) {
    if (!/(^|\/)boomux$/.test(cmd[0] || "")) continue;
    const shellId = boomuxClientShellId(cmd, environOf(pid));
    if (shellId) result.push({ pid, shellId, window: windowForProcess(pid, winByPid) });
    if (result.length >= 32) break;
  }
  return result;
}
function herdrState(winByPid: Map<number, any>): HerdrClient[] {
  return herdrClientPids(cmdByPid).map(pid => ({ pid, socket: herdrSocketFromEnvironment(environOf(pid)), window: windowForProcess(pid, winByPid) }));
}
async function tmuxState(winByPid: Map<number, any>, pids: number[]): Promise<{ panes: TmuxPane[]; windows: Map<string, any> }> {
  const windows = new Map<string, any>();
  const tmuxRunning = [...cmdByPid.values()].some(cmd => cmd.some(arg => /(^|\/)tmux$|^tmux: server$/.test(arg)));
  if (!tmuxRunning || !Bun.which("tmux")) return { panes: [], windows };
  const sockets = new Set<string>();
  for (const pid of pids) {
    if (!providerOf(cmdByPid.get(pid) || [])) continue;
    const socket = tmuxSocketFromEnvironment(environOf(pid));
    if (socket) sockets.add(socket);
    if (sockets.size >= 8) break;
  }
  if (!sockets.size) sockets.add("");
  const formatPane = "#{pane_pid}\t#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_current_path}\t#{pane_active}";
  // Two clients on one session usually sit on different panes; key by the
  // client's current pane so a card focuses the terminal actually showing it,
  // and fall back to the session only when no client is on that pane.
  const formatClient = "#{client_pid}\t#{session_name}\t#{pane_id}";
  const panes: TmuxPane[] = [];
  for (const socket of [...sockets]) {
    const prefix = socket ? ["tmux", "-S", socket] : ["tmux"];
    const [paneText, clientText] = await Promise.all([
      run([...prefix, "list-panes", "-a", "-F", formatPane], 650),
      run([...prefix, "list-clients", "-F", formatClient], 650),
    ]);
    panes.push(...parseTmuxPanes(paneText, socket));
    for (const client of parseTmuxClients(clientText, socket)) {
      const window = windowForProcess(client.pid, winByPid);
      if (!window) continue;
      if (client.paneId) { const paneKey = client.server + "\0pane\0" + client.paneId; if (!windows.has(paneKey)) windows.set(paneKey, window); }
      const key = client.server + "\0" + client.session;
      if (!windows.has(key)) windows.set(key, window);
    }
  }
  return { panes, windows };
}

export const MAX_GIT_CWDS_PER_TICK = 64;
export const MAX_CI_REPOS_PER_TICK = 24;
export function collectSessionCwds(sessions: Array<{ _cwd?: string; startedAt?: number }>, limit = MAX_GIT_CWDS_PER_TICK): string[] {
  const ordered = sessions.slice().sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
  const seen = new Set<string>();
  for (const session of ordered) {
    const dir = session._cwd || "";
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (seen.size >= limit) break;
  }
  return [...seen];
}
export function applyBackgroundHosts(
  hosts: SessionHost[],
  options: { registered?: ClaudeAgent; isCursorWorker?: boolean },
): SessionHost[] {
  if (options.registered?.kind === "background") {
    const existing = hosts.find(host => host.kind === "background");
    if (existing) { existing.label = "background · claude daemon"; existing.attachId = options.registered.jobId; }
    else hosts.push({ kind: "background", label: "background · claude daemon", attachId: options.registered.jobId });
  }
  if (options.isCursorWorker && !hosts.some(host => host.kind === "background")) {
    hosts.push({ kind: "background", label: "background · cursor worker" });
  }
  // A daemon-hosted or worker session has no terminal: it was reparented to
  // systemd or launched by an IDE and the multiplexer ids still in its
  // environment belong to whoever launched it. Keep the background host and
  // drop borrowed orca/herdr/boomux hosts before resolving client windows.
  if (hosts.some(host => host.kind === "background")) {
    for (let i = hosts.length - 1; i >= 0; i--)
      if (hosts[i].kind === "orca" || hosts[i].kind === "herdr" || hosts[i].kind === "boomux") hosts.splice(i, 1);
  }
  return hosts;
}

async function liveSessions(pids: number[], options: { light?: boolean } = {}) {
  const light = !!options.light;
  let clients: any[] = [];
  try { clients = parseJsonBounded(await run(["hyprctl", "clients", "-j"], 1000), 50_000, 16) || []; } catch {}
  // Shape-check every client: a null entry, a non-integer pid or a non-string
  // address used to throw here and blank the whole desk.
  clients = (Array.isArray(clients) ? clients : []).filter((c: any) =>
    c && typeof c === "object" && Number.isInteger(c.pid) && c.pid > 0 && typeof c.address === "string");
  const winByPid = new Map<number, any>(clients.map((c: any) => [c.pid, c]));
  const sessions: any[] = [];
  // Cursor's own turn_ended marker, read once per worker while its transcript
  // is in hand. The only real busy signal on this desk: every other provider
  // is inferred from a terminal title or a systemd inhibitor.
  const cursorBusyByPid = new Map<number, boolean>();
  const [gpuByPid, tmux, claudeRegistry] = await Promise.all([
    light ? Promise.resolve(new Map<number, number>()) : gpuMemoryByPid(),
    tmuxState(winByPid, pids),
    claudeAgents(),
  ]);
  const leases = hermesLeases();
  const hermesByPid = hermesSessionByPid(leases);
  const hermesTurns = hermesTurnPids(leases);
  const gatewayChats = hermesGatewayChats();
  const herdrClients = herdrState(winByPid);
  const boomuxClients = boomuxState(winByPid);
  const isAgentProc = (procPid: number, procCmd: string[]) => agentProviderOf(procPid, procCmd, hermesByPid, gatewayChats.length > 0);
  for (const pid of pids) {
    const cmd = cmdByPid.get(pid) || [];
    const prov = isAgentProc(pid, cmd); if (!prov) continue;
    const p = info(pid); if (!p) continue;
    // skip children of an already-reported agent process (subagents, helpers)
    let anc = info(p.ppid), child = false;
    while (anc && anc.pid > 1) { if (isAgentProc(anc.pid, anc.cmd)) { child = true; break; } anc = info(anc.ppid); }
    if (child) continue;
    // Direct terminals share ancestry with the agent. Multiplexer servers do
    // not, so tmux is resolved through its pane and attached client below.
    let w: any = windowForProcess(p.pid, winByPid, prov);
    const environ = environOf(p.pid);
    const hosts = sessionHostsFromEnvironment(environ);
    for (const ancestor of processAncestors(p.pid).slice(1)) {
      const daemon = backgroundDaemonKind(cmdByPid.get(ancestor) || []);
      if (daemon) { hosts.push({ kind: "background", label: "background · " + daemon + " daemon" }); break; }
      const supervisor = daemonOwnerOf(cmdByPid.get(ancestor) || []);
      if (supervisor) {
        hosts.push({ kind: "daemon", label: "run by " + supervisor.label, owner: supervisor.owner, attach: supervisor.attach });
        break;
      }
    }
    const registered = prov === "claude" ? claudeRegistry.get(p.pid) : undefined;
    const isCursorWorker = prov === "cursor" && cursorIsWorker(p.cmd, environ);
    applyBackgroundHosts(hosts, { registered, isCursorWorker });
    const tmuxHost = hosts.find(host => host.kind === "tmux");
    const tmuxSocket = tmuxSocketFromEnvironment(environ);
    const pane = tmuxPaneForAncestors(processAncestors(p.pid), tmux.panes, tmuxHost?.paneId || "", tmuxSocket);
    if (pane) {
      const attachedWindow = tmux.windows.get(pane.server + "\0pane\0" + pane.paneId) || tmux.windows.get(pane.server + "\0" + pane.session) || null;
      if (!tmuxHost) hosts.push({ kind: "tmux", label: "tmux" });
      const host = hosts.find(item => item.kind === "tmux")!;
      host.session = pane.session; host.window = pane.window; host.pane = pane.pane; host.paneId = pane.paneId;
      host.attached = !!attachedWindow;
      host.activePane = tmux.windows.has(pane.server + "\0pane\0" + pane.paneId);
      host.server = pane.server;
      host.label = "tmux " + pane.session + ":" + pane.window + "." + pane.pane;
      if (!w && attachedWindow) w = attachedWindow;
    }
    // Herdr-hosted agent with no direct window: attach the client terminal so
    // the card is clickable; focusSession() then asks Herdr for the pane.
    // Boomux first: a shell created from inside Herdr inherits HERDR_* into its
    // environment, so both hosts appear; the terminal actually belongs to the
    // innermost one. When Boomux resolves, the inherited Herdr host is dropped.
    const boomuxHost = hosts.find(host => host.kind === "boomux");
    if (boomuxHost && !w) {
      const clientWindow = boomuxWindowFor(boomuxHost, boomuxClients, clients);
      if (clientWindow) {
        w = clientWindow; boomuxHost.attached = true;
        for (let i = hosts.length - 1; i >= 0; i--) if (hosts[i].kind === "herdr") hosts.splice(i, 1);
      }
    }
    const herdrHost = hosts.find(host => host.kind === "herdr");
    if (herdrHost) {
      if (!w) {
        const clientWindow = herdrWindowFor(herdrHost, herdrClients);
        if (clientWindow) w = clientWindow;
      }
      // Herdr renders every workspace inside a single window, so most agents
      // reach it through their own ancestry and the lookup above never runs.
      // Setting attached only on that branch left every ordinary Herdr session
      // reporting "not attached" while its pane was perfectly reachable.
      herdrHost.attached = !!w;
    }
    const sessionIds = processSessionIds(p.pid, prov, p.cmd);
    // Claude's own registry wins over heuristics: exact id, display name, and
    // whether this is a background session we can `claude attach` to.
    let sessionName = "";
    let registryBusy: boolean | null = null;
    let registryBlocked = false;
    if (registered) {
      if (registered.sessionId && !sessionIds.includes(registered.sessionId)) sessionIds.unshift(registered.sessionId);
      sessionName = registered.name;
      if (registered.status === "busy") registryBusy = true; else if (registered.status === "idle") registryBusy = false;
      registryBlocked = registered.state === "blocked";
    }
    // The IDE's worker is driven from the Cursor window, never from a terminal,
    // so it is unattended in exactly the sense Claude's --bg sessions are:
    // dimmed, and stale once it has been idle for hours. Its live chat comes
    // from the newest transcript under its own working directory, which is
    // exact — Cursor records it as the file's mtime.
    if (isCursorWorker) {
      const chat = cursorCurrentChat(process.env.CURSOR_HOME || join(HOME, ".cursor"), p.cwd);
      if (chat.session && !sessionIds.includes(chat.session)) sessionIds.unshift(chat.session);
      if (chat.path) cursorBusyByPid.set(p.pid, cursorTranscriptBusy(readHistoryTail(chat.path)));
    }
    const sample = processTreeSample(p.pid);
    // The lease names the backend process; the card is the launcher above it.
    if (prov === "hermes" && hermesByPid.size)
      for (const child of sample.pids) {
        const id = hermesByPid.get(child);
        if (id && !sessionIds.includes(id)) { sessionIds.unshift(id); break; }
      }
    // state.db ids, newest first, so the chat's own prompts give the card its
    // topic and its last-activity time.
    if (prov === "hermes" && hermesIsGateway(p.cmd))
      for (const id of [...gatewayChats].reverse()) if (!sessionIds.includes(id)) sessionIds.unshift(id);
    // A reused pid with a fresh process must not inherit the old baseline.
    const agentKey = `${p.pid}:${Math.round(p.start)}`;
    currentAgentRaw[agentKey] = sample.ticks;
    const presentation = sessionPresentation(w, p.cmd);
    sessions.push({
      provider: prov, pid: p.pid, cwd: shortPath(p.cwd), project: basename(p.cwd || "") || "/",
      _cwd: p.cwd,
      startedAt: p.start, uptimeSec: Math.max(0, (now - p.start) / 1000),
      session: sessionIds[0] || "", sessionIds,
      name: sessionName,
      jobId: registered?.jobId || "",
      hosts,
      _registryBusy: registryBusy,
      _registryBlocked: registryBlocked,
      window: presentation.window,
      args: presentation.args,
      resources: {
        cpuPct: resourceDelta(sample.ticks, prev.agents?.[agentKey], dt),
        rss: sample.rss,
        processes: sample.pids.length,
        gpuMemory: sample.pids.reduce((sum, child) => sum + (gpuByPid.get(child) || 0), 0) || null,
      },
    });
  }
  const sessionPids = new Set(sessions.map((s: any) => s.pid as number));
  const turnBusy = new Set<number>();
  for (const pid of pids) {
    if (!cmdIsTurnInhibitor(cmdByPid.get(pid) || [])) continue;
    let q = info(pid);
    while (q && q.pid > 1) {
      if (sessionPids.has(q.pid)) { turnBusy.add(q.pid); break; }
      q = info(q.ppid);
    }
  }
  for (const s of sessions) {
    // A tmux window title describes the pane the client is showing. For a
    // pane that is not on screen, the title is somebody else's.
    const tmuxHostOf = (s.hosts || []).find((host: any) => host.kind === "tmux");
    if (tmuxHostOf && tmuxHostOf.attached && !tmuxHostOf.activePane && s.window) s.window = { ...s.window, title: "" };
    const titleBusy = !!(s.window && titleLooksBusy(s.window.title));
    s.busy = sessionBusyState({
      provider: s.provider,
      registryBusy: s._registryBusy,
      transcriptBusy: cursorBusyByPid.has(s.pid) ? cursorBusyByPid.get(s.pid) : null,
      titleBusy,
      turnBusy: turnBusy.has(s.pid) || (s.provider === "hermes" && hermesTurns.has(s.pid)),
    });
    if (!s.busy && s.window && titleLooksBusy(s.window.title) && s.provider === "grok")
      s.window = { ...s.window, title: "" };
  }
  // Sort newest-first BEFORE collecting cwds so the newest active sessions get
  // priority for git refresh (up to 64, matching parseGitWant) and CI fan-out
  // (capped at 24), instead of lowest /proc PIDs starving newer sessions.
  sessions.sort((a, b) => b.startedAt - a.startedAt);
  const cwds = collectSessionCwds(sessions, MAX_GIT_CWDS_PER_TICK);
  const gitCache = loadGitCache();
  if (!light) {
    const wantedGit = planGitRefresh(cwds, gitCache, Date.now());
    if (wantedGit.length) await startGitWorker(wantedGit);
  }
  const ciByCwd = light
    ? new Map<string, Promise<any>>()
    : new Map(cwds.slice(0, MAX_CI_REPOS_PER_TICK).map(cwd => [cwd, githubCiState(cwd, gitCache.repos[cwd]?.origin)] as const));
  await Promise.all(sessions.map(async session => {
    const entry = session._cwd ? gitCache.repos[session._cwd] || null : null;
    const ci = session._cwd && ciByCwd.has(session._cwd) ? await ciByCwd.get(session._cwd) : null;
    session.repoRoot = entry?.root ? shortPath(entry.root) : "";
    // An agent working in ~/.no-mistakes/worktrees/<hash>/<ULID> was labelled
    // with the ULID, which names nothing. Prefer the repo the worktree came
    // from and keep the id as detail, so the card says what the work is about
    // and the inspector can still say exactly which worktree it is.
    if (opaqueProjectName(session.project)) {
      const resolved = entry?.remoteName || (entry?.root ? basename(entry.root) : "");
      if (resolved && !opaqueProjectName(resolved)) {
        session.worktreeId = session.project;
        session.project = resolved;
      }
    }
    session.git = entry?.state || null;
    session.changes = entry?.changes || null;
    session.ci = ci;
    // Title words like "permission" or "failed" describe the TASK while the
    // agent is still working. Only an idle agent can be blocked/waiting/done.
    let signal = session.busy ? null : attentionSignal(session.window?.title, session.git?.conflicts || 0);
    // Claude reporting "blocked" means it is waiting on the human — a real
    // signal, not a title guess.
    if (session._registryBlocked && !session.busy && (!signal || signal.state === "done"))
      signal = { state: "waiting", reason: "Claude reports it is blocked on you", action: "answer", detail: String(session.window?.title || session.name || "") };
    session.attention = signal?.state || "";
    session.attentionReason = signal?.reason || "";
    session.attentionAction = signal?.action || "";
    session.attentionDetail = signal?.detail || "";
    delete session._cwd; delete session._registryBusy; delete session._registryBlocked;
  }));
  return sessions;
}

// ---------------------------------------------------------------- AI history
// Every redaction rule below needs one of these literals to match at all, so
// text without any of them cannot change and skips the regex chain.
// Each poll redacts every prompt it reads (about 7,700 on a busy desk, six in
// a hundred of which mention anything credential-shaped), and the chain was
// the largest single cost in the collector's own CPU. The test suite checks
// this prefilter against the full chain on thousands of generated strings.
const CREDENTIAL_HINT = /-----begin|eyj|:\/\/|akia|asia|aiza|xox|secret|token|password|passwd|api[_ -]?key|apikey|private_key|access_key|auth|sk[-_]|gh[opusr]_|github_pat_|xai-|glpat-|hf_|npm_|ntn_|crsr_/i;
// Titles and history excerpts can end mid-quote. Consume escaped characters
// together and mask through the end when the closing quote is missing.
const quotedCredential = /(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$))/.source;
const credentialValue = "(?:" + quotedCredential + "|[^\\s\"']+)";
const envCredential = new RegExp(/\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH)[A-Z0-9_]*\s*=\s*)/.source + credentialValue, "g");
const flagCredential = new RegExp(/(--(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|password|passwd|secret)\b(?:\s+|=))/.source + credentialValue, "gi");
const labeledCredential = new RegExp(/(\b(?:api[_ -]?key|access[_ -]?token|auth[_ -]?token|token|password|passwd|secret)\b\s*(?:is\b|=|:)\s*)/.source + credentialValue, "gi");
const jsonCredential = new RegExp(/(["'](?:api[_ -]?key|(?:access|auth|refresh)[_ -]?token|token|password|passwd|(?:client[_ -]?)?secret|authorization)["']\s*:\s*)/.source + quotedCredential, "gi");
export function redactCredentials(value: unknown): string {
  const text = String(typeof value === "object" ? "" : (value || ""));
  return CREDENTIAL_HINT.test(text) ? redactCredentialsFull(text) : text;
}
export function redactCredentialsFull(value: unknown): string {
  return String(typeof value === "object" ? "" : (value || ""))
    // PEM blocks, JWTs, authenticated URLs, cloud-style keys and env-style
    // credential assignments. Best-effort by design: it cannot know every
    // format, so the README says "redacted" not "guaranteed".
    .replace(/-----BEGIN[^-]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END[^-]{0,40}PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "eyJ[redacted]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@"']+:)[^\s\/@"']+@/gi, "$1[redacted]@")
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "$1[redacted]")
    .replace(/\b(AIza)[A-Za-z0-9_-]{20,}\b/g, "$1[redacted]")
    .replace(/\b(xox[abprs]-)[A-Za-z0-9-]{10,}\b/g, "$1[redacted]")
    .replace(jsonCredential, "$1[redacted]")
    .replace(envCredential, "$1[redacted]")
    // Common token formats. Keep a small prefix so the redaction is still recognizable.
    .replace(/\b(sk-(?:proj-|ant-)?|sk[_-](?:live|test)_|gh[opusr]_|github_pat_|xai-|glpat-|hf_|npm_|ntn_|crsr_)[A-Za-z0-9_-]{12,}\b/gi, "$1[redacted]")
    .replace(/\b(authorization\s*:\s*(?:bearer|basic)\s+)[^\s"']+/gi, "$1[redacted]")
    // Credential CLI flags, with either a separate value or --flag=value.
    .replace(flagCredential, "$1[redacted]")
    // Credentials pasted as explicit assignments or natural-language "token/key: value" pairs.
    // An explicitly labeled credential is redacted whatever its length —
    // "password: hunter2" is still a password.
    .replace(labeledCredential, "$1[redacted]");
}
export function safePrompt(value: unknown): string {
  return redactCredentials(value).replace(TOPIC_CONTROL_CHARS, "").slice(0, 140);
}
function heatmapInit() {
  // 7 days x 24 hours, local time, oldest first; each cell {total, byProvider}
  const cells: any[] = [];
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) cells.push({ d, h, n: 0, p: {} as Record<string, number> });
  return cells;
}
const heat = heatmapInit();
const heatDays = localDayStarts(now, 7);
const start7 = heatDays[0];
export function activityCellIndex(ts: unknown, dayStarts: unknown): number {
  const time = Number(ts);
  if (!Number.isFinite(time) || !Array.isArray(dayStarts) || dayStarts.length !== 7) return -1;
  const day = localDayIndex(time, dayStarts.map(Number));
  if (day < 0 || day > 6) return -1;
  const hour = new Date(time).getHours();
  return day * 24 + hour;
}
function bump(ts: number, prov: string) {
  if (ts < start7 || ts > now + 60000) return;
  const index = activityCellIndex(ts, heatDays);
  if (index < 0) return;
  const cell = heat[index]; cell.n++; cell.p[prov] = (cell.p[prov] || 0) + 1;
}
const recent: any[] = [];
const todayStart = (() => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); })();
const counts: Record<string, { today: number; week: number; total: number }> = {};
// A row dated 2099 used to count as today AND sort above every real task.
export function plausibleTimestamp(ts: unknown, stamp = now): boolean {
  const time = Number(ts);
  return Number.isFinite(time) && time > 946_684_800_000 && time <= stamp + 60_000;
}
function cnt(prov: string, ts: number) {
  if (!plausibleTimestamp(ts)) return;
  const c = counts[prov] ||= { today: 0, week: 0, total: 0 };
  c.total++; if (ts >= todayStart) c.today++; if (ts >= start7) c.week++;
}

// Cache only redacted records. Rebuild on rotation, truncation, partial
// records or when the rolling byte window moves past the previous start.
export function historyRows(path: string, provider: "claude" | "codex") {
  const file = provider + "-rows.json";
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return [];
    const key = [path, st.dev, st.ino].join(":");
    const saved = process.argv.includes("--report") ? readJson(join(STATE_DIR, file)) : null;
    const start = Math.max(0, st.size - MAX_FILE_BYTES);
    const reusable = saved?.key === key && Array.isArray(saved.rows) && saved.start === start &&
      Number.isSafeInteger(saved.end) && saved.end >= start && saved.end <= st.size &&
      (saved.size < st.size || (saved.size === st.size && saved.mtime === st.mtimeMs));
    const offset = reusable ? saved.end : start;
    const rows = reusable ? saved.rows : [];
    if (offset === st.size) return rows;
    const buffer = Buffer.alloc(st.size - offset);
    if (readSync(fd, buffer, 0, buffer.length, offset) !== buffer.length) return [];
    const end = buffer.lastIndexOf(10) + 1;
    function append(text: string) {
      for (const line of text.split("\n")) {
        if (!line) continue;
        const e = parseJsonBounded(line, 2048, 12);
        const ts = provider === "claude" ? Number(e?.timestamp) : Number(e?.ts) * 1000;
        if (!Number.isFinite(ts) || ts <= 0) continue;
        rows.push({ ts, session: cleanSessionId(provider === "claude" ? e.sessionId : e.session_id),
          text: safePrompt(provider === "claude" ? e.display : e.text),
          project: provider === "claude" ? shortPath(String(e.project || "")) : "" });
      }
    }
    const complete = buffer.subarray(0, end).toString();
    append(offset === start && start > 0 ? dropPartialFirstLine(complete) : complete);
    if (process.argv.includes("--report") && rows.length <= 2048 && end > 0) {
      try { writePrivateStateFile(STATE_DIR, file, JSON.stringify({ key, start, end: offset + end, size: st.size, mtime: st.mtimeMs, rows })); } catch {}
    }
    if (end || !start) append(buffer.subarray(end).toString());
    return rows;
  } catch { return []; }
  finally { if (fd >= 0) closeSync(fd); }
}

function claudeHistory() {
  const p = join(process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude"), "history.jsonl");
  const rows = historyRows(p, "claude");
  for (const row of rows) {
    bump(row.ts, "claude"); cnt("claude", row.ts);
    if (plausibleTimestamp(row.ts)) recent.push({ provider: "claude", ...row });
  }
  return rows.length ? { present: true, prompts: rows.length } : { present: false };
}
// Codex history.jsonl carries no cwd, which left every Codex row on the desk
// with a blank project and made RESUME open a terminal in $HOME. The working
// directory lives in the session_meta header of the matching rollout file, and
// the session id is in that file's name — so read only the first bytes.
export function rolloutSessionId(fileName: string): string {
  const match = fileName.match(/rollout-.*?-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
  return cleanSessionId(match?.[1]);
}
export function rolloutCwd(head: string): string {
  const line = String(head || "").split("\n")[0] || "";
  const match = line.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.){0,4096})"/);
  if (!match) return "";
  try { return JSON.parse('"' + match[1] + '"'); } catch { return ""; }
}
function codexSessionDirectories(base: string): Map<string, string> {
  const result = new Map<string, string>();
  const root = join(base, "sessions");
  const files: string[] = [];
  // sessions/YYYY/MM/DD/rollout-*.jsonl — newest day first; stop as soon as the
  // cap is reached so a day with a huge number of rollouts is not enumerated.
  outer: for (const year of ls(root).sort().reverse().slice(0, 4))
    for (const month of ls(join(root, year)).sort().reverse().slice(0, 12))
      for (const day of ls(join(root, year, month)).sort().reverse().slice(0, 31)) {
        const names = ls(join(root, year, month, day)).filter(file => file.endsWith(".jsonl")).sort().reverse().slice(0, MAX_COLLECTION_ITEMS);
        for (const file of names) files.push(join(root, year, month, day, file));
        if (files.length >= MAX_COLLECTION_ITEMS) break outer;
      }
  for (const path of files.slice(0, MAX_COLLECTION_ITEMS)) {
    const id = rolloutSessionId(basename(path));
    if (!id || result.has(id)) continue;
    const cwd = rolloutCwd(readRegularFileHead(path, 4096) || "");
    if (cwd) result.set(id, shortPath(cwd));
  }
  return result;
}

function codexHistory() {
  const base = process.env.CODEX_HOME || join(HOME, ".codex");
  if (!existsSync(base)) return { present: false };
  const rows = historyRows(join(base, "history.jsonl"), "codex");
  const directories = codexSessionDirectories(base);
  const prompts = rows.length;
  for (const row of rows) {
    bump(row.ts, "codex"); cnt("codex", row.ts);
    if (plausibleTimestamp(row.ts)) recent.push({ ...row, provider: "codex", project: directories.get(row.session) || "" });
  }
  const threads: any[] = [];
  for (const l of (read(join(base, "session_index.jsonl")) || "").split("\n").filter(Boolean)) {
    try {
      const e = parseJsonBounded(l, 2048, 12);
      const updatedAt = e ? Date.parse(uiString(e.updated_at, 64)) : NaN;
      if (e && Number.isFinite(updatedAt)) threads.push({ id: cleanSessionId(e.id), name: uiString(redactCredentials(e.thread_name), 120), updatedAt });
    } catch {}
  }
  // session_index.jsonl is append-only: a renamed thread gets a second line
  // with the same id, so keep only its newest line or the count runs high and a
  // thread shows twice on the card.
  const newest = new Map<string, any>();
  for (const thread of threads) { const kept = newest.get(thread.id); if (!kept || thread.updatedAt > kept.updatedAt) newest.set(thread.id, thread); }
  const unique = [...newest.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  return { present: true, prompts, threads: unique.slice(0, 8), threadCount: unique.length };
}
// Kimi Code keeps one wire.jsonl event log per session under
// sessions/<wd-hash>/<session-id>/agents/main/. Its context.append_message
// events carry an epoch-ms "time"; session_index.jsonl maps ids to workDirs.
// user-history/*.jsonl has no timestamps, so it cannot feed the heatmap.
function kimiHistory() {
  const base = join(HOME, ".kimi-code");
  if (!existsSync(base)) return { present: false };
  const workDirBySession = new Map<string, string>();
  for (const l of (read(join(base, "session_index.jsonl")) || "").split("\n").filter(Boolean).slice(-MAX_COLLECTION_ITEMS)) {
    try {
      const e = parseJsonBounded(l, 2048, 12);
      const id = cleanSessionId(e?.sessionId), dir = uiString(e?.workDir, 512);
      if (id && dir) workDirBySession.set(id, shortPath(dir));
    } catch {}
  }
  let prompts = 0;
  const candidates: Array<{ wire: string; session: string; mtimeMs: number }> = [];
  for (const wd of ls(join(base, "sessions")).slice(0, MAX_COLLECTION_ITEMS)) {
    const wdFull = join(base, "sessions", wd);
    try { const st = lstatSync(wdFull); if (st.isSymbolicLink() || !st.isDirectory()) continue; } catch { continue; }
    for (const sid of ls(wdFull).slice(0, MAX_COLLECTION_ITEMS)) {
      const sidFull = join(wdFull, sid);
      try { const st = lstatSync(sidFull); if (st.isSymbolicLink() || !st.isDirectory()) continue; } catch { continue; }
      const wire = join(sidFull, "agents", "main", "wire.jsonl");
      try {
        const st = lstatSync(wire);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        candidates.push({ wire, session: cleanSessionId(sid), mtimeMs: st.mtimeMs });
      } catch { continue; }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { wire, session } of candidates.slice(0, MAX_COLLECTION_ITEMS)) {
    const txt = readHistoryTail(wire) || "";
    for (const l of txt.split("\n").filter(Boolean)) {
      if (!l.includes('"context.append_message"') || !l.includes('"role":"user"')) continue;
      try {
        const e = parseJsonBounded(l, 8192, 12);
        const ts = Number(e?.time);
        if (!Number.isFinite(ts) || ts <= 0) continue;
        const parts = e?.message?.content;
        const raw = typeof parts === "string" ? parts : Array.isArray(parts) ? parts.find((p: any) => p && p.type === "text")?.text : "";
        const text = uiString(raw, 4096).trim();
        // Reminders/cron envelopes arrive as synthetic user messages; slash
        // commands are UI actions, not prompts. Filter before counting.
        if (!text || text.startsWith("<") || text.startsWith("/")) continue;
        prompts++;
        bump(ts, "kimi"); cnt("kimi", ts);
        if (!plausibleTimestamp(ts)) continue;
        recent.push({ provider: "kimi", ts, project: workDirBySession.get(session) || "", text: safePrompt(text), session });
      } catch {}
    }
  }
  return { present: true, prompts };
}

// Grok >= 1.0 gives every session its own directory under the encoded cwd
// (sessions/<encoded-cwd>/<session-id>/), while prompts stay in the one
// prompt_history.jsonl per cwd that older builds also wrote. Counting the
// directories reports sessions that have not been prompted yet, which the
// history alone cannot see.
function grokHistory() {
  const base = process.env.GROK_HOME || join(HOME, ".grok");
  if (!existsSync(base)) return { present: false };
  const activeRaw = readJson(join(base, "active_sessions.json"));
  const active = Array.isArray(activeRaw) ? activeRaw : [];
  const sessionIds = new Set<string>();
  // Capped like every other provider walk: an uncapped listing does an lstat,
  // a .cwd read and a history tail per directory, every tick.
  for (const dir of ls(join(base, "sessions")).slice(0, MAX_COLLECTION_ITEMS)) {
    const full = join(base, "sessions", dir);
    try { const state = lstatSync(full); if (state.isSymbolicLink() || !state.isDirectory()) continue; } catch { continue; }
    // A group name over 255 bytes is a slug plus a hash; grok records the real
    // working directory in a .cwd file beside the sessions.
    const project = shortPath((read(join(full, ".cwd"), 4096) || "").trim() || decodeProjectDir(dir));
    const history = readHistoryTail(join(full, "prompt_history.jsonl")) || "";
    for (const l of history.split("\n").filter(Boolean)) {
      try {
        const e = parseJsonBounded(l, 2048, 12), ts = Date.parse(e?.timestamp);
        if (!Number.isFinite(ts)) continue;
        const session = String(e.session_id || "");
        if (session) sessionIds.add(session);
        bump(ts, "grok"); cnt("grok", ts);
        if (plausibleTimestamp(ts)) recent.push({ provider: "grok", ts, project, text: safePrompt(e.prompt), session });
      } catch {}
    }
    for (const entry of ls(full).slice(0, MAX_COLLECTION_ITEMS)) {
      if (!cleanSessionId(entry) || sessionIds.has(entry)) continue;
      try { const state = lstatSync(join(full, entry)); if (state.isSymbolicLink() || !state.isDirectory()) continue; } catch { continue; }
      sessionIds.add(entry);
    }
  }
  const activeSessions = active.filter((a: any) => a && typeof a === "object")
    .slice(0, MAX_COLLECTION_ITEMS)
    .map((a: any) => ({
      pid: Number.isInteger(a.pid) && a.pid > 0 ? a.pid : null,
      cwd: shortPath(uiString(a.cwd, 512)),
      openedAt: (() => { const t = Date.parse(uiString(a.opened_at, 64)); return Number.isFinite(t) ? t : null; })(),
    }))
    .filter((a: any) => a.pid !== null);
  return { present: true, sessions: sessionIds.size, active: activeSessions };
}

// ------------------------------------------------------------------- Cursor
// Cursor keeps one JSONL per chat at
// ~/.cursor/projects/<dashed-cwd>/agent-transcripts/<chatId>/<chatId>.jsonl,
// in the same {role, message:{content:[{type,text}]}} shape Claude Code writes.
// Two things it does NOT have: a single history file, and a timestamp field.
// The only clock is a <timestamp> tag the client injects into the user turn,
// with the file's mtime as the fallback.

// The directory name is the working directory with every "/" turned into "-",
// which is ambiguous the moment a path segment contains a dash of its own:
// home-jttraino-repos-four-monorepo is /home/jttraino/repos/four-monorepo, not
// /home/jttraino/repos/four/monorepo. Resolve it against the filesystem
// instead of guessing — take the shortest segment at each step that exists,
// extending it across dashes until it does. `exists` is injectable so this
// stays testable without touching the real tree.
export function cursorProjectPath(dir: string, exists: (path: string) => boolean = existsSync): string {
  const name = String(dir || "");
  // "empty-window" is Cursor's own placeholder for a window with no folder open.
  if (!name || name === "empty-window" || name.startsWith(".")) return "";
  const parts = name.split("-");
  if (parts.length > 64) return "";
  let path = "";
  for (let i = 0; i < parts.length; ) {
    let segment = parts[i];
    let next = i + 1;
    while (!exists(path + "/" + segment) && next < parts.length) segment += "-" + parts[next++];
    const candidate = path + "/" + segment;
    if (!exists(candidate)) return "";
    path = candidate;
    i = next;
  }
  return path;
}

// The client wraps the prompt in <user_query> and prepends a <timestamp>. Strip
// both: the card wants what the human typed, not the envelope.
export function cursorUserText(message: any): string {
  const content = message?.content;
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content))
    for (const block of content)
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  const joined = parts.join(" ");
  const query = joined.match(/<user_query>([\s\S]*?)<\/user_query>/);
  return (query ? query[1] : joined.replace(/<timestamp>[\s\S]*?<\/timestamp>/g, " ")).trim();
}

const CURSOR_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// "<timestamp>Wednesday, Sep 16, 2026, 3:37 PM (UTC-4)</timestamp>". Parsed
// rather than handed to Date.parse, which reads that string inconsistently and
// silently ignores the offset on some builds.
export function cursorTimestamp(text: unknown): number {
  const match = String(text || "").match(
    /<timestamp>[^<]*?([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4}),\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s*\(UTC([+-]\d{1,2})(?::?(\d{2}))?\)/i,
  );
  if (!match) return 0;
  const month = CURSOR_MONTHS.indexOf(match[1].toLowerCase());
  if (month < 0) return 0;
  const day = +match[2], year = +match[3], minute = +match[5];
  let hour = +match[4] % 12;
  if (match[6].toUpperCase() === "PM") hour += 12;
  const sign = match[7].startsWith("-") ? -1 : 1;
  const offset = sign * (Math.abs(+match[7]) * 60 + (+(match[8] || 0)));
  const ms = Date.UTC(year, month, day, hour, minute) - offset * 60_000;
  return plausibleTimestamp(ms) ? ms : 0;
}

// A transcript ends with {"type":"turn_ended","status":...} once the agent has
// finished. A trailing assistant turn without it means the agent is still
// working — a real signal, unlike the terminal-title guessing every other
// provider needs.
export function cursorTranscriptBusy(text: unknown): boolean {
  const lines = String(text || "").split("\n").filter(line => line.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry: any;
    try { entry = parseJsonBounded(lines[i], 4096, 12); } catch { continue; }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "turn_ended") return false;
    if (entry.role) return entry.role === "assistant";
  }
  return false;
}

export function cursorChatId(dir: string): string {
  return cleanSessionId(dir);
}

// The reverse of cursorProjectPath: the transcript directory for a working
// directory is that path with every "/" turned into "-".
export function cursorWorkspaceDir(cwd: string): string {
  const path = String(cwd || "");
  if (!path.startsWith("/")) return "";
  return path.replace(/\/+$/, "").replace(/^\//, "").replace(/\//g, "-");
}

// Which chat a worker is on right now. inferSessionIdsFromRecent cannot answer
// this: it only accepts a prompt within half an hour of launch, which fits a
// terminal agent prompted right after starting and not a worker that lives as
// long as the IDE window. Observed on a real desk — a worker launched at
// 16:02:50 whose chat opened at 16:34, 31 minutes later and just outside that
// window. Cursor already records the answer as file mtime, so read it.
export function cursorCurrentChat(
  base: string,
  cwd: string,
  list: (path: string) => string[] = ls,
  modified: (path: string) => number = path => { try { return lstatSync(path).mtimeMs; } catch { return 0; } },
): { session: string; path: string } {
  const dir = cursorWorkspaceDir(cwd);
  if (!dir) return { session: "", path: "" };
  const root = join(base, "projects", dir, "agent-transcripts");
  let best = { session: "", path: "", at: -1 };
  for (const chat of list(root).slice(0, MAX_COLLECTION_ITEMS)) {
    const session = cursorChatId(chat);
    if (!session) continue;
    const path = join(root, chat, `${chat}.jsonl`);
    const at = modified(path);
    if (at > best.at) best = { session, path, at };
  }
  return { session: best.session, path: best.path };
}

function cursorHistory() {
  const base = process.env.CURSOR_HOME || join(HOME, ".cursor");
  const root = join(base, "projects");
  if (!existsSync(root)) return { present: false };
  let chats = 0, prompts = 0, busy = 0;
  for (const dir of ls(root).slice(0, MAX_COLLECTION_ITEMS)) {
    const transcripts = join(root, dir, "agent-transcripts");
    if (!existsSync(transcripts)) continue;
    const project = shortPath(cursorProjectPath(dir));
    for (const chat of ls(transcripts).slice(0, MAX_COLLECTION_ITEMS)) {
      const session = cursorChatId(chat);
      if (!session) continue;
      const path = join(transcripts, chat, `${chat}.jsonl`);
      const text = readHistoryTail(path);
      if (!text) continue;
      chats++;
      if (cursorTranscriptBusy(text)) busy++;
      // mtime is the fallback clock for a turn whose <timestamp> is missing or
      // unparseable, so a chat still lands on the heatmap in roughly the right
      // hour instead of vanishing.
      let mtime = 0;
      try { mtime = lstatSync(path).mtimeMs; } catch {}
      for (const line of text.split("\n").filter(Boolean)) {
        let entry: any;
        try { entry = parseJsonBounded(line, 8192, 12); } catch { continue; }
        if (!entry || entry.role !== "user") continue;
        const raw = cursorUserText(entry.message);
        if (!raw) continue;
        const ts = cursorTimestamp(JSON.stringify(entry.message?.content ?? "")) || mtime;
        if (!plausibleTimestamp(ts)) continue;
        prompts++;
        bump(ts, "cursor"); cnt("cursor", ts);
        recent.push({ provider: "cursor", ts, project, text: safePrompt(raw), session });
      }
    }
  }
  return { present: true, sessions: chats, prompts, busy };
}

function hermesTimestampMs(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
}

// Hermes stores sessions in SQLite (~/.hermes/state.db), not a prompt jsonl.
// Recent Tasks only ingested Claude/Grok/Codex/OpenCode files, so Hermes work
// never appeared. Paths come from HERMES_HOME or $HOME/.hermes.
function hermesHistory() {
  const home = process.env.HERMES_HOME || join(HOME, ".hermes");
  const path = join(home, "state.db");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return { present: false };
  } catch { return { present: false }; }
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const countRows = db.query(`
      SELECT m.timestamp AS timestamp FROM messages m
        JOIN sessions s ON s.id = m.session_id
       WHERE m.role = 'user' AND ifnull(m.active, 1) = 1 AND m.timestamp IS NOT NULL
         AND ifnull(s.archived, 0) = 0 AND ifnull(s.hidden, 0) = 0
         AND ifnull(s.source, '') NOT IN ('cron')
       ORDER BY m.id DESC LIMIT 4000
    `).all() as any[];
    for (const row of countRows) {
      const ts = hermesTimestampMs(row.timestamp);
      if (ts) { bump(ts, "hermes"); cnt("hermes", ts); }
    }
    // One Recent row per user prompt, like Claude jsonl — not one stale session title.
    const rows = db.query(`
      SELECT m.timestamp AS ts, substr(m.content, 1, 280) AS text,
             s.id AS session, s.cwd AS project
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
       WHERE m.role = 'user' AND ifnull(m.active, 1) = 1
         AND ifnull(s.archived, 0) = 0 AND ifnull(s.hidden, 0) = 0
         AND ifnull(s.source, '') NOT IN ('cron')
       ORDER BY m.id DESC
       LIMIT 2000
    `).all() as any[];
    let prompts = 0;
    const sessionIds = new Set<string>();
    for (const row of rows) {
      const ts = hermesTimestampMs(row.ts);
      const session = cleanProviderSessionId("hermes", row.session);
      const text = safePrompt(row.text || "");
      if (!ts || !text) continue;
      prompts++;
      if (session) sessionIds.add(session);
      if (plausibleTimestamp(ts)) recent.push({ provider: "hermes", ts, project: shortPath(String(row.project || "")), text, session });
    }
    return { present: true, prompts, sessions: sessionIds.size };
  } catch (error) {
    return { present: true, prompts: 0, sessions: 0, error: String(error) };
  } finally {
    try { db?.close(); } catch {}
  }
}

// ------------------------------------------------------------------ Grok Bot
// The xAI desktop app keeps its client state as one file per "slice" under
// sand-client-persistence, each named by the RFC 4648 base32 of the slice key.
// The roster slice is the bot list: name, last message, unread and awaiting
// state. It is plain JSON; transcripts are never opened.
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function decodeBase32(value: string): string {
  if (!value || value.length > 512) return "";
  let bits = 0, accumulator = 0;
  const bytes: number[] = [];
  for (const character of value.toUpperCase()) {
    if (character === "=") break;
    const index = BASE32_ALPHABET.indexOf(character);
    if (index < 0) return "";
    accumulator = (accumulator << 5) | index;
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((accumulator >> bits) & 0xff); }
  }
  return Buffer.from(bytes).toString("utf8");
}
// Bot replies are markdown; a card is one wrapped line of plain text.
export function grokBotLine(value: unknown): string {
  // Redact before flattening markdown: stripping _ would turn ghp_ into ghp
  // and leave the secret body. Redact again after flatten for tokens that
  // were wrapped in markup. Cap last, same 140 as every other prompt.
  const flattened = redactCredentials(uiString(value, 480))
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return redactCredentials(flattened).slice(0, 140);
}
export function grokBotRow(row: any): any | null {
  if (!row || typeof row !== "object") return null;
  const name = uiString(row.name, 64);
  if (!name) return null;
  const last = row.lastEntry && typeof row.lastEntry === "object" ? row.lastEntry : {};
  const activity = Number(row.lastActivityAt) || Number(row.updatedAt) || 0;
  return {
    id: cleanSessionId(row.id),
    name,
    // The bot's own last line is the closest thing Grok Bot has to a terminal
    // title, so it becomes the card's topic. Redacted like every other prompt.
    lastText: grokBotLine(last.text),
    unread: Number.isInteger(row.unreadCount) && row.unreadCount > 0 ? row.unreadCount : (row.hasUnread ? 1 : 0),
    awaiting: !!row.awaitingUserResponse,
    updatedAt: plausibleTimestamp(activity) ? activity : 0,
    hidden: !!row.isHiddenFromSidebar,
  };
}
function grokBotHistory() {
  const dir = join(HOME, ".config", "Grok Bot", "sand-client-persistence");
  if (!existsSync(dir)) return { present: false };
  const rows: any[] = [];
  let selected = "";
  for (const file of ls(dir).slice(0, MAX_COLLECTION_ITEMS)) {
    if (!file.endsWith(".blob")) continue;
    const key = decodeBase32(file.slice(0, -".blob".length));
    if (key.endsWith(".roster.last-roster")) {
      // One roster per signed-in account; merge them and let the id dedupe.
      const value = readJson(join(dir, file))?.value;
      if (Array.isArray(value?.rows)) rows.push(...value.rows.slice(0, MAX_COLLECTION_ITEMS));
    } else if (key.endsWith(".selection.last-agent")) {
      selected = cleanSessionId(readJson(join(dir, file))?.value?.agentId) || selected;
    }
  }
  const bots: any[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const bot = grokBotRow(row);
    if (!bot) continue;
    const key = bot.id || bot.name;
    if (seen.has(key)) continue;
    seen.add(key);
    bots.push(bot);
  }
  bots.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    present: true,
    sessions: bots.length,
    unread: bots.reduce((sum, bot) => sum + bot.unread, 0),
    awaiting: bots.filter(bot => bot.awaiting).length,
    selected,
    bots: bots.slice(0, MAX_GROK_BOT_CARDS),
  };
}
// Grok Bot runs its whole roster inside one Electron process, so /proc can
// only ever see one agent. The desk wants a card per bot, so the roster is
// expanded into one session each: the app supplies pid, window and uptime,
// the roster supplies the identity, the last line, and the Needs You state.
export function grokBotAttention(bot: any): Record<string, string> {
  if (bot.awaiting) return {
    attention: "waiting",
    attentionReason: `${bot.name} is waiting for your answer`,
    attentionAction: "answer",
    attentionDetail: bot.lastText || bot.name,
  };
  // The reason is part of the notification key, so it must not carry the
  // count: every further message would otherwise re-fire the same alert.
  // One notification when a bot goes unread, and the count lives in the detail.
  if (bot.unread > 0) return {
    attention: "done",
    attentionReason: "has replies you have not read",
    attentionAction: "review",
    attentionDetail: `${bot.unread} unread · ${bot.lastText || bot.name}`,
  };
  return { attention: "", attentionReason: "", attentionAction: "", attentionDetail: "" };
}
export function attachGrokBotRoster(sessions: any[], grokBot: any): void {
  const bots: any[] = (Array.isArray(grokBot?.bots) ? grokBot.bots : [])
    .filter((bot: any) => bot && !bot.hidden)
    .slice(0, MAX_GROK_BOT_CARDS);
  const selected = cleanSessionId(grokBot?.selected);
  for (let index = sessions.length - 1; index >= 0; index--) {
    const session = sessions[index];
    if (session.provider !== "grok-bot") continue;
    // cwd is wherever the launcher ran, usually ~. "pi" is not a project.
    session.project = "Grok Bot";
    if (!bots.length) continue;
    // Every bot shares the one process, so its CPU/RAM/GPU counters describe
    // the app. Attribute them once — to the bot the app currently has open —
    // rather than reporting the same process nine times over.
    const owner = bots.find(bot => bot.id && bot.id === selected) || bots[0];
    sessions.splice(index, 1, ...bots.map(bot => ({
      ...session,
      project: bot.name,
      name: "Grok Bot",
      // A bot is a hosted conversation, not a shell in a directory. Leaving it
      // the launcher's cwd would file every bot under that project and, if the
      // app was started inside a repo, report nine agents colliding on it.
      cwd: "", repoRoot: "", git: null, changes: null, ci: null,
      session: bot.id,
      sessionIds: bot.id ? [bot.id] : [],
      topic: bot.lastText || bot.name,
      topicAt: bot.updatedAt,
      resources: bot === owner ? session.resources : { cpuPct: null, rss: null, processes: null, gpuMemory: null },
      ...grokBotAttention(bot),
    })));
  }
}

export function piUserText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join(" ");
}
export function piSessionIdFromName(fileName: string): string {
  const match = String(fileName || "").match(/_([0-9A-Za-z][0-9A-Za-z_-]{7,127})\.jsonl$/);
  return cleanSessionId(match?.[1]);
}
// Pi and Oh My Pi write the same session format, each under its own root:
// ~/.pi/agent/sessions and ~/.omp/agent/sessions.
function piHistory(root = join(HOME, ".pi", "agent", "sessions"), provider = "pi") {
  if (!existsSync(root)) return { present: false };
  let prompts = 0;
  const sessionIds = new Set<string>();
  let filesSeen = 0;
  for (const group of ls(root).slice(0, MAX_COLLECTION_ITEMS)) {
    const groupPath = join(root, group);
    try { const state = lstatSync(groupPath); if (state.isSymbolicLink() || !state.isDirectory()) continue; } catch { continue; }
    const names = ls(groupPath).filter(name => name.endsWith(".jsonl")).sort().reverse().slice(0, MAX_COLLECTION_ITEMS);
    for (const name of names) {
      if (filesSeen >= MAX_COLLECTION_ITEMS) break;
      const full = join(groupPath, name);
      try { const state = lstatSync(full); if (state.isSymbolicLink() || !state.isFile()) continue; } catch { continue; }
      filesSeen++;
      let cwd = "";
      let session = piSessionIdFromName(name);
      const head = (readRegularFileHead(full, 4096) || "").split("\n")[0] || "";
      try {
        const header = parseJsonBounded(head, 2048, 8);
        if (header && header.type === "session") {
          if (typeof header.cwd === "string") cwd = header.cwd;
          const id = cleanSessionId(header.id);
          if (id) session = id;
        }
      } catch {}
      const text = readHistoryTail(full);
      if (!text) continue;
      for (const line of text.split("\n")) {
        if (!line) continue;
        let entry: any;
        try { entry = parseJsonBounded(line, 4096, 12); } catch { continue; }
        if (!entry || typeof entry !== "object" || entry.type !== "message") continue;
        const message = entry.message && typeof entry.message === "object" ? entry.message : entry;
        if (message.role !== "user") continue;
        const raw = piUserText(message);
        if (!raw) continue;
        const ts = Number(message.timestamp) || Date.parse(String(entry.timestamp || ""));
        if (!Number.isFinite(ts)) continue;
        prompts++;
        if (session) sessionIds.add(session);
        bump(ts, provider); cnt(provider, ts);
        if (plausibleTimestamp(ts)) recent.push({ provider, ts, project: shortPath(cwd), text: safePrompt(raw), session });
      }
    }
    if (filesSeen >= MAX_COLLECTION_ITEMS) break;
  }
  return { present: true, prompts, sessions: sessionIds.size };
}

// Muse (Omarchy's agent) keeps one session.jsonl per session at
// sessions/YYYY/MM/DD/<session-id>/session.jsonl, with its subagents under
// subagent/<id>/ beside it. A prompt the user typed is a
// runtime.user_intent.accepted record whose semantic_kind is "chat" on the main
// surface; its text is the text blocks of model_messages, and recorded_at is in
// MICROseconds. This is the format the real binary writes (1.4.14, a headless
// `muse exec --provider echo --json` run), not a guess.
export function museUserPrompt(entry: any): { ts: number; text: string; session: string } | null {
  if (!entry || typeof entry !== "object" || entry.payload_type !== "runtime.user_intent.accepted") return null;
  const payload = entry.payload;
  if (!payload || typeof payload !== "object" || payload.surface !== "main" || payload.semantic_kind?.kind !== "chat") return null;
  const parts: string[] = [];
  for (const message of (Array.isArray(payload.model_messages) ? payload.model_messages : []).slice(0, 8))
    for (const block of (Array.isArray(message?.content) ? message.content : []).slice(0, 16))
      if (block?.kind === "text" && typeof block.text === "string") parts.push(block.text);
  const text = parts.join("\n").trim();
  const micros = Number(entry.recorded_at);
  if (!text || !Number.isFinite(micros)) return null;
  return { ts: Math.floor(micros / 1000), text, session: cleanSessionId(payload.source_session_id) };
}
export function museWorkspaceRoot(entry: any): string {
  if (!entry || typeof entry !== "object" || entry.payload_type !== "runtime.session.metadata") return "";
  const root = entry.payload?.record?.workspace_root;
  return typeof root === "string" ? root : "";
}
// Token usage: model_completed events carry usage = {input_tokens,
// cached_tokens, output_tokens, reasoning_tokens}. The record names no model, so
// the breakdown has one row, "muse". Muse's schema says cached tokens sit inside
// or beside input tokens depending on the provider; they are kept in their own
// bucket (cache reads, which the desk's burn figure never counts) and never
// added to input, so the worst case is that input runs high, not that a total
// is invented. Subagent journals are not read, so this is the main sessions only.
export function museUsageRow(entry: any, session: string): any | null {
  if (!entry || typeof entry !== "object" || entry.payload_type !== "runtime.session") return null;
  const event = entry.payload?.event;
  if (!event || event.kind !== "model_completed" || !event.usage || typeof event.usage !== "object") return null;
  const micros = Number(entry.recorded_at);
  if (!Number.isFinite(micros) || micros <= 0) return null;
  const u = event.usage;
  return { provider: "muse", model: "muse", ts: Math.floor(micros / 1000), session,
    input: u.input_tokens, output: u.output_tokens, reasoning: u.reasoning_tokens, cacheRead: u.cached_tokens, cacheWrite: 0 };
}
export function museUsageFromRows(rows: any[], stamp = now): any | null {
  const real = (Array.isArray(rows) ? rows : []).filter(row => Number(row.input) + Number(row.output) + Number(row.reasoning) + Number(row.cacheRead) > 0);
  // An all-zero record (the echo provider) is not a measurement; show nothing.
  if (!real.length) return null;
  const usage = opencodeUsageFromRows(real, stamp);
  if (!usage) return null;
  return { ...usage, id: "muse", name: "Muse", usageStatusText: "from Muse's local session logs; sign in to Muse for subscription limits" };
}
const museUsageRows: any[] = [];
// Recent days only (the desk shows 7), a bounded number of sessions, and a
// bounded read of each: Muse's session files carry large per-call records, so a
// short session is already ~150 KB.
const MUSE_HISTORY_DAYS = 14;
const MUSE_MAX_SESSIONS = 24;
const MUSE_FILE_BYTES = 1024 * 1024;
function museHistory(root = join(process.env.XDG_DATA_HOME || join(HOME, ".local/share"), "muse", "sessions")) {
  if (!existsSync(root)) return { present: false };
  const isDir = (path: string) => { try { const state = lstatSync(path); return !state.isSymbolicLink() && state.isDirectory(); } catch { return false; } };
  const numbered = (path: string, width: number) => ls(path).filter(name => new RegExp(`^\\d{${width}}$`).test(name)).sort().reverse();
  const days: string[] = [];
  for (const year of numbered(root, 4)) {
    for (const month of numbered(join(root, year), 2)) {
      for (const day of numbered(join(root, year, month), 2)) {
        days.push(join(root, year, month, day));
        if (days.length >= MUSE_HISTORY_DAYS) break;
      }
      if (days.length >= MUSE_HISTORY_DAYS) break;
    }
    if (days.length >= MUSE_HISTORY_DAYS) break;
  }
  const workspaceOf = (text: string) => {
    for (const line of text.split("\n")) {
      if (!line.includes('"runtime.session.metadata"')) continue;
      const found = museWorkspaceRoot(parseJsonBounded(line, 4096, 12));
      if (found) return found;
    }
    return "";
  };
  let prompts = 0;
  let filesSeen = 0;
  const sessionIds = new Set<string>();
  for (const dayPath of days) {
    if (!isDir(dayPath)) continue;
    for (const name of ls(dayPath).sort().reverse()) {
      if (filesSeen >= MUSE_MAX_SESSIONS) break;
      // The directory name is the session id; "subagent" and dot-directories
      // are not sessions the user typed into.
      const id = cleanSessionId(name);
      const dir = join(dayPath, name);
      if (!id || id !== name || !isDir(dir)) continue;
      const file = join(dir, "session.jsonl");
      try { const state = lstatSync(file); if (state.isSymbolicLink() || !state.isFile()) continue; } catch { continue; }
      filesSeen++;
      const text = readHistoryTail(file, MUSE_FILE_BYTES);
      if (!text) continue;
      const cwd = workspaceOf(text) || workspaceOf(readRegularFileHead(file, 65536) || "");
      for (const line of text.split("\n")) {
        if (line.includes('"model_completed"')) { const row = museUsageRow(parseJsonBounded(line, 4096, 12), id); if (row) museUsageRows.push(row); continue; }
        if (!line.includes('"runtime.user_intent.accepted"')) continue;
        const prompt = museUserPrompt(parseJsonBounded(line, 4096, 12));
        if (!prompt) continue;
        prompts++;
        sessionIds.add(id);
        bump(prompt.ts, "muse"); cnt("muse", prompt.ts);
        if (plausibleTimestamp(prompt.ts)) recent.push({ provider: "muse", ts: prompt.ts, project: shortPath(cwd), text: safePrompt(prompt.text), session: id });
      }
    }
    if (filesSeen >= MUSE_MAX_SESSIONS) break;
  }
  return { present: true, prompts, sessions: sessionIds.size };
}

export function sqliteFileIdentity(path: string): string {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return "";
    let wal = "";
    try {
      const walStat = lstatSync(path + "-wal");
      if (walStat.isFile()) wal = `|${walStat.size}:${Math.round(walStat.mtimeMs)}`;
    } catch {}
    return `${stat.size}:${Math.round(stat.mtimeMs)}${wal}`;
  } catch { return ""; }
}
function opencodeHistory() {
  const dataRoot = process.env.XDG_DATA_HOME || join(HOME, ".local/share");
  const path = join(dataRoot, "opencode/opencode.db");
  // Every other history reader opens with O_NOFOLLOW; a symlinked database
  // would let any SQLite file masquerade as prompt history, and a FIFO would
  // block the native open.
  const identity = sqliteFileIdentity(path);
  if (!identity) return { present: false };
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    // Heatmap/counts need every prompt of the week but only its timestamp;
    // the detailed (text) query below is capped and feeds the Recent list.
    for (const row of db.query(`
      SELECT time_created AS ts FROM message
       WHERE time_created >= ? AND json_valid(data) AND json_extract(data, '$.role') = 'user'
    `).all(start7) as any[]) {
      const ts = Number(row.ts || 0);
      if (ts) { bump(ts, "opencode"); cnt("opencode", ts); }
    }
    // Only the last seven days are ever displayed, and never more than 1000
    // rows; scanning and JSON-decoding the whole table every tick did not
    // scale. json_valid() keeps one corrupt row from zeroing the provider.
    const rows = db.query(`
      SELECT m.session_id AS session, m.time_created AS ts, s.directory AS project,
        (SELECT json_extract(p.data, '$.text')
           FROM part p
          WHERE p.message_id = m.id AND json_valid(p.data) AND json_extract(p.data, '$.type') = 'text'
          ORDER BY p.time_created, p.id LIMIT 1) AS text
        FROM message m
        JOIN session s ON s.id = m.session_id
       WHERE m.time_created >= ? AND json_valid(m.data) AND json_extract(m.data, '$.role') = 'user'
       ORDER BY m.time_created DESC, m.id DESC
       LIMIT 2000
    `).all(start7) as any[];
    // Lifetime totals walk the whole table; recompute only when the file changed.
    const cachedTotals = prev.opencodeTotals && prev.opencodeTotals.identity === identity ? prev.opencodeTotals : null;
    const totals = cachedTotals || { identity, ...(db.query(`
      SELECT COUNT(*) AS prompts, COUNT(DISTINCT session_id) AS sessions
        FROM message WHERE json_valid(data) AND json_extract(data, '$.role') = 'user'
    `).get() as any) };
    currentOpencodeTotals = { identity, prompts: Number(totals.prompts) || 0, sessions: Number(totals.sessions) || 0 };
    if (currentOpencodeTotals.prompts > 0) {
      const c = counts.opencode ||= { today: 0, week: 0, total: 0 };
      c.total = Math.max(c.total, currentOpencodeTotals.prompts);
    }
    const sessions = new Set<string>();
    let prompts = 0;
    for (const row of rows) {
      const ts = Number(row.ts || 0);
      if (!ts || !row.text) continue;
      prompts++;
      const session = cleanSessionId(row.session);
      if (session) sessions.add(session);
      if (plausibleTimestamp(ts)) recent.push({ provider: "opencode", ts, project: shortPath(String(row.project || "")), text: safePrompt(row.text), session });
    }
    return { present: true, prompts: Math.max(prompts, currentOpencodeTotals.prompts), sessions: Math.max(sessions.size, currentOpencodeTotals.sessions) };
  } catch (error) {
    return { present: true, prompts: 0, sessions: 0, error: String(error) };
  } finally {
    try { db?.close(); } catch {}
  }
}
export function shortcutHint(binds: unknown): string {
  if (!Array.isArray(binds)) return "";
  let dashboard = false, overlay = false;
  for (const bind of binds) {
    const arg = typeof bind?.arg === "string" ? bind.arg : "";
    const description = typeof bind?.description === "string" ? bind.description : "";
    dashboard ||= /\binfomarchy\s+toggleDashboard\b/i.test(arg) || /^Infomarchy: toggle wallpaper dashboard$/i.test(description);
    overlay ||= /\btoggle\s+nixfred\.infomarchy\b/i.test(arg) || /^Infomarchy: AI info desk$/i.test(description);
  }
  if (dashboard && overlay) return "";
  const missing = dashboard ? "No overlay shortcut" : overlay ? "No dashboard shortcut" : "No desk shortcuts";
  return missing + " · README → Configure keyboard shortcuts";
}

export function modelServerConfig(raw: string) {
  const servers = new Map<number, string>();
  for (const part of raw.slice(0, 512).split(",")) {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,23}):([1-9]\d{0,4})$/.exec(part.trim());
    if (!match || +match[2] > 65535 || servers.has(+match[2])) continue;
    servers.set(+match[2], match[1]);
    if (servers.size === 4) break;
  }
  return servers;
}

export function modelPeers(output: string | null) {
  if (output === null) return null;
  const peers = new Set<string>();
  let connections = 0;
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    // ss -Htn state established omits the state column on some versions.
    const endpoint = line.trim().split(/\s+/).at(-1)!;
    const ip = endpoint.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").split("%")[0].replace(/^::ffff:/i, "");
    if (!isIP(ip)) return null;
    if (ip === "::1" || ip.startsWith("127.")) continue;
    connections++;
    peers.add(ip);
  }
  return { connections, count: peers.size, addresses: [...peers].slice(0, 4) };
}

// Bun fetch can use HTTP_PROXY even for loopback. A direct HTTP request
// bypasses that environment and never follows redirects.
function localInventoryText(port: number, path: string): Promise<string | null> {
  return new Promise(resolve => {
    const req = httpGet({ hostname: "127.0.0.1", port, path, agent: false }, res => {
      res.on("error", fail);
      if (res.statusCode !== 200) return fail();
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 256 * 1024) return fail();
        chunks.push(chunk);
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    const timer = setTimeout(fail, 450);
    function fail() {
      clearTimeout(timer);
      resolve(null);
      req.destroy();
    }
    req.on("error", fail);
  });
}

async function serverInventory(port: number, path: string) {
  const text = await localInventoryText(port, path);
  const json = text && parseJsonBounded(text, 8192, 12);
  const rows = path === "/api/ps" ? json?.models : json?.data;
  if (!Array.isArray(rows)) return null;
  return rows.slice(0, 8).map(row => {
    const name = path === "/api/ps" ? row?.name : row?.id;
    return typeof name === "string" && name.length <= 512 ? uiString(redactCredentials(name), 96) : "";
  }).filter(Boolean);
}

export async function modelServerState(raw: string) {
  return Promise.all([...modelServerConfig(raw)].map(async ([port, label]) => {
    const ollama = label.toLowerCase() === "ollama";
    const [models, sockets] = await Promise.all([
      (async () => {
        if (ollama) return serverInventory(port, "/api/ps");
        return await serverInventory(port, "/v1/models") ?? await serverInventory(port, "/api/v1/models");
      })(),
      runCommand(["ss", "-Htn", "state", "established", "sport", "=", ":" + port], 500, undefined, undefined, true),
    ]);
    return { label, up: models !== null, models: models ?? [], peers: modelPeers(sockets) };
  }));
}

async function ollamaState() {
  const host = process.env.OLLAMA_HOST || "http://127.0.0.1:11434";
  const base = host.startsWith("http") ? host : "http://" + host;
  const ps = await fetchJson(base + "/api/ps"); const tags = await fetchJson(base + "/api/tags");
  if (!ps && !tags) return { present: false, up: false };
  const loaded = Array.isArray(ps?.models) ? ps.models.slice(0, MAX_MODELS) : [];
  const models = Array.isArray(tags?.models) ? tags.models.slice(0, MAX_MODELS) : [];
  return {
    present: true, up: true,
    loaded: loaded.filter((model: any) => model && typeof model === "object")
      .map((model: any) => ({ name: uiString(model.name, 256), vram: finiteSize(model.size_vram),
        size: finiteSize(model.size), until: uiString(model.expires_at, 64) }))
      .filter((model: any) => !!model.name),
    models: models.filter((model: any) => model && typeof model === "object")
      .map((model: any) => ({
        name: uiString(model.name || model.model, 256),
        size: finiteSize(model.size),
        modifiedAt: uiString(model.modified_at, 64),
        family: uiString(model.details?.family, 64),
        parameterSize: uiString(model.details?.parameter_size, 32),
        quantization: uiString(model.details?.quantization_level, 32),
      })).filter((model: any) => !!model.name),
    modelCount: models.length,
  };
}
async function containerState() {
  if (process.env.INFOMARCHY_SKIP_CONTAINERS === "1")
    return { present: false, engine: null, items: [], up: 0, total: 0 };
  const engine = containerEngine();
  if (!engine) return { present: false, engine: null, items: [], up: 0, total: 0 };
  const items = parseContainerList(await run(containerListArgv(engine), 1500));
  return {
    present: true,
    engine,
    items,
    up: items.filter(item => item.running).length,
    total: items.length,
  };
}
// Omarchy 4.5 writes one record per collector (22 of them, alphabetical), so a
// cap of 16 dropped everything after "muse" even when that agent was in use.
// The aggregate snapshot is bounded by its node budget, not by this cap: all 23
// 4.5 records measured 4.6k of 50k nodes.
const MAX_USAGE_FILES = 48;
const MAX_USAGE_FILE_BYTES = 512 * 1024;

// ---------------------------------------------------------------- API value estimate
// pricing.json is a trimmed, attributed LiteLLM snapshot (see
// THIRD_PARTY_NOTICES.md). Costs are per token. Models not in the table are
// reported as unpriced rather than guessed — an estimate that quietly assumes
// a rate is worse than an honest gap.
type Rate = Record<string, number>;
let pricingTable: Record<string, Rate> | null | undefined;
export function loadPricing(path = join(import.meta.dir, "pricing.json")): Record<string, Rate> {
  if (pricingTable !== undefined) return pricingTable || {};
  const parsed = parseJsonBounded(read(path, 512 * 1024) || "", 20_000, 6);
  const models = parsed && typeof parsed === "object" && parsed.models && typeof parsed.models === "object" ? parsed.models : {};
  pricingTable = {};
  for (const [key, value] of Object.entries(models)) {
    if (!value || typeof value !== "object") continue;
    const rate: Rate = {};
    for (const [field, cost] of Object.entries(value as any)) if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) rate[field] = cost;
    if (Object.keys(rate).length) pricingTable[key] = rate;
  }
  return pricingTable;
}
export function rateForModel(model: unknown, table = loadPricing()): Rate | null {
  const name = String(model || "").trim();
  if (!name) return null;
  const candidates = [name, `anthropic/${name}`, `openai/${name}`, `gemini/${name}`, `xai/${name}`];
  const slash = name.indexOf("/");
  if (slash >= 0) {
    const bare = name.slice(slash + 1);
    if (bare) candidates.push(bare, `anthropic/${bare}`, `openai/${bare}`, `gemini/${bare}`, `xai/${bare}`);
  }
  for (const key of candidates) if (table[key]) return table[key];
  return null;
}
export type TokenUsage = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number };
export function tokenUsageOf(value: any): TokenUsage {
  const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : 0; };
  const v = value && typeof value === "object" ? value : {};
  return { inputTokens: n(v.inputTokens), outputTokens: n(v.outputTokens), cacheReadInputTokens: n(v.cacheReadInputTokens), cacheCreationInputTokens: n(v.cacheCreationInputTokens) };
}
export function estimateValue(usage: TokenUsage, rate: Rate | null): number | null {
  if (!rate) return null;
  // Usage passed here is a cumulative aggregate across many turns, not one
  // request's context window, so per-request >200k surcharges do not apply.
  const parts: Array<[number, number | undefined]> = [
    [usage.inputTokens, rate.input_cost_per_token],
    [usage.outputTokens, rate.output_cost_per_token],
    [usage.cacheReadInputTokens, rate.cache_read_input_token_cost],
    [usage.cacheCreationInputTokens, rate.cache_creation_input_token_cost],
  ];
  // A model priced for input but not for a cache field it actually used is not priced.
  if (parts.some(([count, price]) => count > 0 && typeof price !== "number")) return null;
  return parts.reduce((sum, [count, price]) => sum + count * (price || 0), 0);
}
// Aggregate a {model: usage} map into lifetime totals and an estimated value.
export function valueSummary(byModel: Record<string, any>, table = loadPricing()): { value: number | null; pricedTokens: number; totalTokens: number; unpriced: string[]; totals: TokenUsage } {
  let value = 0, pricedTokens = 0, totalTokens = 0, priced = false;
  const unpriced: string[] = [];
  const totals: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  for (const [model, raw] of Object.entries(byModel || {}).slice(0, 64)) {
    const usage = tokenUsageOf(raw);
    const tokens = usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
    totalTokens += tokens;
    for (const key of Object.keys(totals) as Array<keyof TokenUsage>) totals[key] += usage[key];
    const estimate = estimateValue(usage, rateForModel(model, table));
    if (estimate === null) { if (tokens > 0) unpriced.push(uiString(model, 64)); continue; }
    value += estimate; pricedTokens += tokens; priced = true;
  }
  return { value: priced ? value : null, pricedTokens, totalTokens, unpriced: unpriced.slice(0, 8), totals };
}
// When todayByModel supplies a 4-field TokenUsage object for a model, price
// today's exact token split directly via estimateValue(). Otherwise (scalar
// token count, e.g. Omarchy caches), estimate at the model's blended lifetime
// rate ($/token over everything it has processed).
export function todayValueEstimate(todayByModel: Record<string, any>, lifetimeByModel: Record<string, any>, table = loadPricing()): number | null {
  let value = 0, priced = false;
  for (const [model, raw] of Object.entries(todayByModel || {}).slice(0, 64)) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const todayUsage = tokenUsageOf(raw);
      if (tokenTotal(todayUsage) <= 0) continue;
      const estimate = estimateValue(todayUsage, rateForModel(model, table));
      if (estimate === null) continue;
      value += estimate; priced = true;
      continue;
    }
    const todayTokens = Number(raw);
    if (!Number.isFinite(todayTokens) || todayTokens <= 0) continue;
    const lifetime = tokenUsageOf(lifetimeByModel?.[model]);
    const lifetimeTokens = lifetime.inputTokens + lifetime.outputTokens + lifetime.cacheReadInputTokens + lifetime.cacheCreationInputTokens;
    const lifetimeValue = estimateValue(lifetime, rateForModel(model, table));
    if (lifetimeValue === null || lifetimeTokens <= 0) continue;
    value += todayTokens * (lifetimeValue / lifetimeTokens); priced = true;
  }
  return priced ? value : null;
}
// recentDays from the Agents cache is [{date, messageCount}] where messageCount
// is the day's token total (today's entry equals todayTotalTokens). Align it
// onto the dashboard's seven local days so every provider shares one x-axis.
export function alignDailyTokens(recentDays: unknown, dayKeys: string[]): number[] {
  const byDate = new Map<string, number>();
  for (const entry of (Array.isArray(recentDays) ? recentDays : []).slice(0, 62)) {
    if (!entry || typeof entry !== "object") continue;
    const date = uiString((entry as any).date, 10), tokens = Number((entry as any).messageCount ?? (entry as any).tokens);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(tokens) && tokens >= 0) byDate.set(date, tokens);
  }
  return dayKeys.map(key => byDate.get(key) || 0);
}
export function localDayKey(stamp: number): string {
  const d = new Date(stamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
export function normalizeUsageLimit(limit: any, stamp = now): any | null {
  if (!limit || typeof limit !== "object") return null;
  const percent = Number(limit.percent);
  return {
    label: uiString(limit.label ?? limit.title, 64),
    title: uiString(limit.title ?? limit.label, 64),
    percent: Number.isFinite(percent) ? Math.max(0, Math.min(10, percent)) : 0,
    resetsAt: uiString(limit.resetsAt, 40),
    forecast: limitForecast(limit, stamp),
  };
}
// Per-model breakdown. Anthropic publishes a real rate-limit window per model
// family (that is where "Fable Weekly" comes from); OpenAI and xAI do not, so
// for those the honest equivalent is each model's share of the work. Built by
// union of whatever the provider reports, so a model that ships tomorrow shows
// up on its own — nothing here knows the name of a single model.
export function usageModelBreakdown(j: any): any[] {
  const count = (value: unknown) => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? n : 0; };
  const asMap = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value)) ? value as Record<string, any> : {};
  const today = asMap(j.todayTokensByModel), lifetime = asMap(j.modelUsage), sessions = asMap(j.modelSessions);
  const ids: string[] = [];
  for (const source of [today, lifetime, sessions])
    for (const key of Object.keys(source).slice(0, 32)) {
      const id = uiString(key, 64);
      if (id && !ids.includes(id)) ids.push(id);
    }
  const tokensOf = (value: unknown) => {
    if (typeof value === "number") return count(value);
    const entry = asMap(value);
    return count(entry.inputTokens) + count(entry.outputTokens) + count(entry.cacheReadInputTokens) + count(entry.cacheCreationInputTokens);
  };
  const models = ids.map(id => ({
    id,
    todayTokens: tokensOf(today[id]),
    lifetimeTokens: tokensOf(lifetime[id]),
    sessions: count(sessions[id]),
  }));
  const todayTotal = models.reduce((sum, m) => sum + m.todayTokens, 0);
  const lifetimeTotal = models.reduce((sum, m) => sum + m.lifetimeTokens, 0);
  // Share of today when there was any work today, otherwise of lifetime, so a
  // quiet morning still shows the mix rather than a row of empty bars.
  return models
    .map(m => ({ ...m, share: todayTotal ? m.todayTokens / todayTotal : lifetimeTotal ? m.lifetimeTokens / lifetimeTotal : 0 }))
    .sort((a, b) => (b.todayTokens - a.todayTokens) || (b.lifetimeTokens - a.lifetimeTokens) || (b.sessions - a.sessions) || a.id.localeCompare(b.id))
    .slice(0, 8);
}
// OpenCode is the only agent on this desk that fans out across providers: one
// install answers from a Kimi coding plan, an opencode-go model, a local Ollama
// and OpenAI in the same week. Omarchy ships no collector for it, so without
// this the subscription bar simply has nothing to say about any of them.
//
// Every assistant message it writes carries providerID, modelID and a full
// token block, so the numbers come from the same file the prompt history
// already reads. No network call, and nothing here knows a model name: the key
// is provider/model, so a plan that arrives tomorrow shows up on its own.
//
// Burn excludes cache reads, the same convention the rest of the desk uses:
// they are the cheap path and would swamp the scale.
export function opencodeUsageFromRows(rows: any[], stamp = now): any | null {
  const count = (value: unknown) => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? n : 0; };
  if (!Array.isArray(rows) || !rows.length) return null;
  const dayStart = new Date(stamp); dayStart.setHours(0, 0, 0, 0);
  const todayFrom = dayStart.getTime();
  const modelUsage: Record<string, any> = {}, todayModelUsage: Record<string, TokenUsage> = {}, modelSessions: Record<string, Set<string>> = {};
  const todayTokensByModel: Record<string, number> = {}, byDay = new Map<string, number>();
  const sessions = new Set<string>(), todaySessions = new Set<string>(), days = new Set<string>();
  let todayPrompts = 0, totalPrompts = 0, todayTotalTokens = 0;
  for (const row of rows) {
    const provider = uiString(row?.provider, 48), model = uiString(row?.model, 48);
    const ts = Number(row?.ts || 0);
    if (!provider || !model || !plausibleTimestamp(ts, stamp)) continue;
    const key = provider === model ? model : `${provider}/${model}`;
    const input = count(row?.input), output = count(row?.output);
    const reasoning = count(row?.reasoning), cacheRead = count(row?.cacheRead), cacheWrite = count(row?.cacheWrite);
    const burn = input + output + reasoning + cacheWrite;
    const entry = modelUsage[key] || (modelUsage[key] = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
    entry.inputTokens += input; entry.outputTokens += output + reasoning;
    entry.cacheReadInputTokens += cacheRead; entry.cacheCreationInputTokens += cacheWrite;
    const session = uiString(row?.session, 64);
    if (session) { sessions.add(session); (modelSessions[key] || (modelSessions[key] = new Set())).add(session); }
    totalPrompts++;
    const day = localDayKey(ts);
    days.add(day);
    byDay.set(day, (byDay.get(day) || 0) + burn);
    if (ts >= todayFrom) {
      todayPrompts++; todayTotalTokens += burn;
      todayTokensByModel[key] = (todayTokensByModel[key] || 0) + burn;
      const todayEntry = todayModelUsage[key] || (todayModelUsage[key] = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
      todayEntry.inputTokens += input; todayEntry.outputTokens += output + reasoning;
      todayEntry.cacheReadInputTokens += cacheRead; todayEntry.cacheCreationInputTokens += cacheWrite;
      if (session) todaySessions.add(session);
    }
  }
  if (!totalPrompts) return null;
  const activeDates = [...days].sort();
  return {
    schemaVersion: 1, id: "opencode", name: "OpenCode", ready: true, scope: "local",
    hasLocalStats: true, hasPromptStats: true, tierLabel: "", usageStatusText: "",
    // OpenCode publishes no rate-limit window, so there is no honest meter to
    // draw. The per-model breakdown is the truthful equivalent.
    limits: [],
    updatedAt: stamp,
    todayPrompts, todaySessions: todaySessions.size, todayTotalTokens, todayTokensByModel, todayModelUsage,
    totalPrompts, totalSessions: sessions.size, activeDays: activeDates.length, activeDates: activeDates.slice(-31),
    modelUsage,
    modelSessions: Object.fromEntries(Object.entries(modelSessions).map(([k, v]) => [k, v.size])),
    recentDays: activeDates.slice(-31).map(date => ({ date, tokens: byDay.get(date) || 0 })),
  };
}
function opencodeUsage(): any | null {
  const dataRoot = process.env.XDG_DATA_HOME || join(HOME, ".local/share");
  const path = join(dataRoot, "opencode/opencode.db");
  // Same guard as the prompt reader: never follow a symlink into an arbitrary
  // SQLite file, and never block on a FIFO.
  try { if (!lstatSync(path).isFile()) return null; } catch { return null; }
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const rows = db.query(`
      SELECT json_extract(data, '$.providerID') AS provider,
             json_extract(data, '$.modelID')    AS model,
             time_created                       AS ts,
             session_id                         AS session,
             json_extract(data, '$.tokens.input')       AS input,
             json_extract(data, '$.tokens.output')      AS output,
             json_extract(data, '$.tokens.reasoning')   AS reasoning,
             json_extract(data, '$.tokens.cache.read')  AS cacheRead,
             json_extract(data, '$.tokens.cache.write') AS cacheWrite
        FROM message
       WHERE json_valid(data) AND json_extract(data, '$.role') = 'assistant'
       ORDER BY time_created DESC
       LIMIT 20000
    `).all() as any[];
    return opencodeUsageFromRows(rows);
  } catch { return null; }
  finally { try { db?.close(); } catch {} }
}
export function normalizeUsage(j: any, stamp = now): any {
  const count = (value: unknown) => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? n : 0; };
  const modelUsage: Record<string, any> = {};
  for (const [key, value] of Object.entries(j.modelUsage && typeof j.modelUsage === "object" ? j.modelUsage : {}).slice(0, 32)) {
    const name = uiString(key, 64); if (!name) continue;
    modelUsage[name] = value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).slice(0, 8).map(([k, v]) => [uiString(k, 32), typeof v === "string" ? uiString(v, 64) : count(v)]))
      : count(value);
  }
  const recentDays = (Array.isArray(j.recentDays) ? j.recentDays : []).slice(0, 31)
    .map((day: any) => day && typeof day === "object"
      ? Object.fromEntries(Object.entries(day).slice(0, 8).map(([k, v]) => [uiString(k, 32), typeof v === "string" ? uiString(v, 32) : count(v)]))
      : count(day));
  const lifetime = valueSummary(j.modelUsage && typeof j.modelUsage === "object" ? j.modelUsage : {});
  const rawTodayTokens = j.todayTokensByModel && typeof j.todayTokensByModel === "object" && !Array.isArray(j.todayTokensByModel) ? j.todayTokensByModel : {};
  const rawTodayUsage = j.todayModelUsage && typeof j.todayModelUsage === "object" && !Array.isArray(j.todayModelUsage) ? j.todayModelUsage : null;
  const todaySource: Record<string, any> = { ...rawTodayTokens };
  if (rawTodayUsage) for (const [k, v] of Object.entries(rawTodayUsage)) todaySource[k] = v;
  const todayValue = todayValueEstimate(todaySource, j.modelUsage && typeof j.modelUsage === "object" ? j.modelUsage : {});
  const dayKeys = heatDays.map(localDayKey);
  const usageStatusText = uiString(j.usageStatusText, 160);
  // Omarchy's collector seeds authHelpText with "Run `claude auth login`…"
  // even on a successful limits probe. The desk then looks expired until a
  // CLI poke refreshes the meters. Help is only real when a status is set.
  const authHelpText = usageStatusText ? uiString(j.authHelpText, 200) : "";
  return {
    name: uiString(j.name, 64), ready: j.ready !== false, tierLabel: uiString(j.tierLabel, 32),
    // A provider that publishes no token counts must not read as one that used
    // no tokens. "0 tok" is a measurement; absent data is not.
    hasTokenData: count(j.todayTotalTokens) > 0 || Object.keys(modelUsage).length > 0 || recentDays.length > 0,
    models: usageModelBreakdown(j),
    // Ship the projection from the tested implementation instead of letting
    // the QML re-derive it (the copy there had drifted out of test coverage).
    limits: (Array.isArray(j.limits) ? j.limits : []).slice(0, 16).map((limit: any) => normalizeUsageLimit(limit, stamp)).filter(Boolean),
    todayPrompts: count(j.todayPrompts), todaySessions: count(j.todaySessions), todayTotalTokens: count(j.todayTotalTokens),
    totalPrompts: count(j.totalPrompts), totalSessions: count(j.totalSessions),
    updatedAt: typeof j.updatedAt === "string" ? uiString(j.updatedAt, 40) : count(j.updatedAt),
    modelUsage, recentDays, usageStatusText,
    authHelpText,
    // Seven aligned daily token totals (oldest first) for the trend chart, and
    // API-value estimates from the attributed price table.
    dailyTokens: alignDailyTokens(j.recentDays, dayKeys),
    value: {
      lifetime: lifetime.value, today: todayValue,
      pricedShare: lifetime.totalTokens ? lifetime.pricedTokens / lifetime.totalTokens : 0,
      unpriced: lifetime.unpriced,
      totals: lifetime.totals,
    },
  };
}
const LOCAL_USAGE_STATUS = "local session totals, not subscription limits";
const GROK_BILLING_FILE = "grok-billing.json";
const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
export const GROK_BILLING_REFRESH_MS = 60 * 1000;
const GROK_PRODUCT_LABELS: Record<string, string> = {
  GrokBuild: "BUILD", PRODUCT_GROK_BUILD: "BUILD",
  GrokVoice: "VOICE", PRODUCT_GROK_VOICE: "VOICE",
  GrokChat: "CHAT", PRODUCT_GROK_CHAT: "CHAT",
  GrokImagine: "IMAGINE", PRODUCT_GROK_IMAGINE: "IMAGINE",
};
export function parseGrokCreditsConfig(value: any): { percent: number; resetsAt: string; products: { label: string; percent: number }[] } | null {
  if (!value || typeof value !== "object") return null;
  const cfg = value.config && typeof value.config === "object" ? value.config : value;
  const raw = Number(cfg.creditUsagePercent);
  if (!Number.isFinite(raw) || raw < 0) return null;
  const percent = Math.max(0, Math.min(1, raw / 100));
  const period = cfg.currentPeriod && typeof cfg.currentPeriod === "object" ? cfg.currentPeriod : {};
  const resetsAt = uiString(period.end || cfg.billingPeriodEnd, 40);
  const products: { label: string; percent: number }[] = [];
  const rows = Array.isArray(cfg.productUsage) ? cfg.productUsage : [];
  for (const row of rows.slice(0, 4)) {
    if (!row || typeof row !== "object") continue;
    const p = Number(row.usagePercent);
    if (!Number.isFinite(p) || p < 0) continue;
    const key = uiString(row.product, 32);
    const label = GROK_PRODUCT_LABELS[key] || key.replace(/^Grok/i, "").toUpperCase().slice(0, 12);
    if (label) products.push({ label, percent: Math.max(0, Math.min(1, p / 100)) });
  }
  return { percent, resetsAt, products };
}
export function grokBillingFromUnifiedLog(text: string): { percent: number; resetsAt: string; products: { label: string; percent: number }[] } | null {
  let latest: any = null;
  for (const line of String(text || "").split("\n")) {
    if (!line.includes("billing: fetched credits config")) continue;
    const parsed = parseJsonBounded(line, 4096, 8);
    if (parsed && typeof parsed === "object" && parsed.msg === "billing: fetched credits config") latest = parsed;
  }
  const ctx = latest && latest.ctx && typeof latest.ctx === "object" ? latest.ctx : null;
  return ctx ? parseGrokCreditsConfig(ctx) : null;
}
function grokBillingMeters(parsed: { percent: number; resetsAt: string; products: { label: string; percent: number }[] } | null): any[] {
  if (!parsed) return [];
  const out: any[] = [{ label: "WEEKLY", title: "WEEKLY", percent: parsed.percent, resetsAt: parsed.resetsAt }];
  for (const row of parsed.products.slice(0, 3)) {
    if (row.label === "WEEKLY") continue;
    out.push({ label: row.label, title: row.label, percent: row.percent, resetsAt: parsed.resetsAt });
  }
  return out;
}
function grokCliAccessToken(): string {
  const path = join(process.env.GROK_HOME || join(HOME, ".grok"), "auth.json");
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (!st.isFile() || st.nlink !== 1 || (uid >= 0 && st.uid !== uid) || (st.mode & 0o077) || st.size > 16_384) return "";
    const buf = Buffer.allocUnsafe(st.size);
    const n = readSync(fd, buf, 0, buf.byteLength, 0);
    const parsed = parseJsonBounded(buf.subarray(0, n).toString("utf8"), 16_384, 8);
    if (!parsed || typeof parsed !== "object") return "";
    let expired = "";
    for (const rec of Object.values(parsed)) {
      if (!rec || typeof rec !== "object") continue;
      const key = String((rec as any).key || "");
      if (key.length < 20 || key.length > 4000) continue;
      const exp = Date.parse(String((rec as any).expires_at || ""));
      if (Number.isFinite(exp) && exp < now - 30_000) { if (!expired) expired = key; continue; }
      return key;
    }
    return expired;
  } catch { return ""; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
async function fetchGrokBilling(): Promise<any | null> {
  const token = grokCliAccessToken();
  if (!token) return null;
  try {
    const r = await fetch(GROK_BILLING_URL, {
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      headers: {
        Authorization: "Bearer " + token,
        "X-XAI-Token-Auth": "xai-grok-cli",
        Accept: "application/json",
        "user-agent": "xai-grok-cli",
      },
    });
    if (!r.ok) return null;
    const text = await boundedStream(r.body, 16 * 1024);
    if (text === null) return null;
    const parsed = parseJsonBounded(text, 16 * 1024, 8);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch { return null; }
}
// HARD REFRESH skips the 60-second cache but not this floor, so repeated
// clicks cannot turn into one authenticated request each.
export const GROK_BILLING_FORCE_FLOOR_MS = 10_000;
export function grokBillingRefreshDue(existing: any, stamp: number, force = false): boolean {
  const attemptedAt = Number(existing && existing.attemptedAt || existing && existing.fetchedAt || 0);
  if (attemptedAt > 0 && stamp >= attemptedAt && stamp - attemptedAt < (force ? GROK_BILLING_FORCE_FLOOR_MS : GROK_BILLING_REFRESH_MS)) return false;
  return true;
}
// flock operates on the inherited stdin descriptor's open-file description.
// Keeping our descriptor open holds the lock after flock exits; closing it
// (including process death) releases it. Never unlink/replace the lock inode.
async function withGrokBillingLock(directory: string, action: () => Promise<void>): Promise<void> {
  if (!ensurePrivateStateDir(directory)) return;
  let fd = -1;
  try {
    fd = openSync(join(directory, "grok-billing.lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const state = fstatSync(fd);
    if (!state.isFile() || state.nlink !== 1 || state.uid !== process.getuid!() || (state.mode & 0o077) || state.size !== 0) return;
    const proc = Bun.spawn(["/usr/bin/flock", "--nonblock", "0"], { stdin: fd, stdout: "ignore", stderr: "ignore" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([proc.exited, new Promise<number>(resolve => { timer = setTimeout(() => resolve(-1), 1000); })]);
    clearTimeout(timer);
    if (code === -1) { await terminate(proc); return; }
    if (code !== 0) return;
    await action();
  } catch {}
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export async function refreshGrokBilling(options: {
  directory?: string; stamp?: number; force?: boolean; enabled?: boolean;
  fetchBilling?: () => Promise<any>; readLog?: () => string;
} = {}) {
  if (!(options.enabled ?? grokBillingAllowed())) return;
  const directory = options.directory ?? STATE_DIR;
  const cached = parseJsonBounded(readRegularFileLimited(join(directory, GROK_BILLING_FILE), 4096) || "", 4096, 8);
  if (!grokBillingRefreshDue(cached, options.stamp ?? Date.now(), options.force ?? FORCE_REFRESH)) return;
  await withGrokBillingLock(directory, async () => {
    const stamp = options.stamp ?? Date.now();
    const existing = parseJsonBounded(readRegularFileLimited(join(directory, GROK_BILLING_FILE), 4096) || "", 4096, 8);
    if (!grokBillingRefreshDue(existing, stamp, options.force ?? FORCE_REFRESH)) return;
    // Persist the attempt before I/O, so failures and interrupted collectors
    // receive the same backoff as successful requests.
    const attempted = { ...(existing && typeof existing === "object" ? existing : {}), attemptedAt: stamp };
    if (!writePrivateStateFile(directory, GROK_BILLING_FILE, JSON.stringify(attempted) + "\n")) return;
    const live = parseGrokCreditsConfig(await (options.fetchBilling ?? fetchGrokBilling)());
    const fromLog = live ? null : grokBillingFromUnifiedLog(options.readLog ? options.readLog() : (readHistoryTail(join(process.env.GROK_HOME || join(HOME, ".grok"), "logs", "unified.jsonl"), 64 * 1024) || ""));
    const parsed = live || fromLog;
    if (!parsed) return;
    const next = { fetchedAt: stamp, attemptedAt: stamp, source: live ? "live" : "log", percent: parsed.percent, resetsAt: parsed.resetsAt, products: parsed.products, limits: grokBillingMeters(parsed) };
    writePrivateStateFile(directory, GROK_BILLING_FILE, JSON.stringify(next) + "\n");
  });
}
function normalizeLimitRows(rows: unknown, fallbackReset = ""): any[] {
  const out: any[] = [];
  if (!Array.isArray(rows)) return out;
  for (const row of rows.slice(0, 4)) {
    if (!row || typeof row !== "object") continue;
    const percent = Number((row as any).percent);
    const label = uiString((row as any).label ?? (row as any).title, 32);
    const resetsAt = uiString((row as any).resetsAt, 40) || fallbackReset;
    if (!label || !Number.isFinite(percent) || percent < 0) continue;
    out.push({ label, title: label, percent: Math.max(0, Math.min(1, percent)), resetsAt });
  }
  return out;
}
// A row whose window has already reset measures a period that is over. When
// fetches keep failing the file keeps its last result, so drop it here.
function unexpiredLimitRows(rows: any[], stamp: number): any[] {
  return rows.filter(row => {
    const resetsAt = Date.parse(String(row.resetsAt || ""));
    return !(Number.isFinite(resetsAt) && resetsAt <= stamp);
  });
}
// grok-billing.json is only kept fresh while the billing opt-in is on. Once it
// is off the file is ignored, so an old percentage is never shown as current.
// Grok CLI's own log is still read: it costs no request.
export function grokObservedLimits(directory = STATE_DIR, liveAllowed = grokBillingAllowed(), stamp = Date.now()): any[] {
  if (liveAllowed) {
    const liveRaw = readRegularFileLimited(join(directory, GROK_BILLING_FILE), 4096);
    const live = liveRaw ? parseJsonBounded(liveRaw, 4096, 8) : null;
    const fromLive = unexpiredLimitRows(normalizeLimitRows(live && live.limits, uiString(live && live.resetsAt, 40)), stamp);
    if (fromLive.length) return fromLive;
  }
  if (directory !== STATE_DIR) return [];
  return unexpiredLimitRows(grokBillingMeters(grokBillingFromUnifiedLog(readHistoryTail(join(process.env.GROK_HOME || join(HOME, ".grok"), "logs", "unified.jsonl"), 64 * 1024) || "")), stamp);
}
export function withGrokObservedLimits(record: any, directory = STATE_DIR, liveAllowed = grokBillingAllowed()): any {
  const limits = grokObservedLimits(directory, liveAllowed);
  if (!limits.length) return record;
  return {
    ...record,
    limits,
    tierLabel: "weekly",
    usageStatusText: "weekly pool from Grok billing, plus local " + (record.hasTokenData ? "token totals" : "session counts"),
  };
}
const MAX_GROK_USAGE_SESSIONS = 256;
// The newest session names are lstat'd to find the newest files, so the scan
// is bounded too.
const MAX_GROK_USAGE_CANDIDATES = 1024;
// A real turn_completed line is under 1 KiB. A longer line is tool output.
const MAX_GROK_TURN_LINE = 16 * 1024;
// One pass reads at most this much, newest session first. A file not reached
// keeps its place and is read on a later pass.
const MAX_GROK_READ_BYTES = 16 * 1024 * 1024;
const MAX_GROK_READ_MS = 150;
const GROK_READ_CHUNK = 1024 * 1024;
const MAX_GROK_FILE_MODELS = 16;
const MAX_GROK_TURN_IDS = 512;
// readJson refuses a prev file over MAX_JSON_NODES, which would lose every
// other field kept there, so the Grok entries stay well under it.
const MAX_GROK_PREV_NODES = 20_000;
// Revisit offsets that skipped valid records with whitespace around the colon.
const GROK_USAGE_VERSION = "grok-usage-v4";
const GROK_TURN_NEEDLE = Buffer.from('"turn_completed"');
let currentGrokUsageFiles: any = null;

function nToken(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}
function addTokenUsage(into: TokenUsage, add: TokenUsage): void {
  into.inputTokens += add.inputTokens;
  into.outputTokens += add.outputTokens;
  into.cacheReadInputTokens += add.cacheReadInputTokens;
  into.cacheCreationInputTokens += add.cacheCreationInputTokens;
}
function tokenTotal(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens;
}
// Burn leaves out cache reads, the rule opencodeUsageFromRows states.
function tokenBurn(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheCreationInputTokens;
}
// Grok's usage block overlaps: on every local updates.jsonl line checked,
// totalTokens is inputTokens + outputTokens, cachedReadTokens is part of
// inputTokens and reasoningTokens is no larger than outputTokens. So cached
// reads come out of input, and output is taken as it is. That reasoning sits
// inside output is inferred from the total, xAI does not document it.
// cacheCreationTokens has only been seen as 0, so it stays separate, as
// Claude reports it.
function grokTokenFields(raw: any): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const cacheRead = nToken(raw.cachedReadTokens);
  const usage: TokenUsage = {
    inputTokens: Math.max(0, nToken(raw.inputTokens) - cacheRead),
    outputTokens: nToken(raw.outputTokens),
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: nToken(raw.cacheCreationTokens),
  };
  return tokenTotal(usage) > 0 ? usage : null;
}
function stampOfUpdate(value: any): number {
  const raw = value && typeof value === "object" ? value.timestamp : 0;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw > 1e12 ? raw : raw * 1000;
  const parsed = Date.parse(String(raw || ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
export type GrokTurn = { id: string; ts: number; models: Record<string, TokenUsage> };
// Grok writes one usage record per turn, not a running total: each
// turn_completed update has its own prompt_id, and modelCalls and inputTokens
// fall between turns. Only that exact record shape counts, so a usage-shaped
// object inside tool or model output is never read as usage.
export function grokTurnFromUpdate(value: any, sessionId: string, stamp = now): GrokTurn | null {
  if (!sessionId || !value || typeof value !== "object" || value.method !== "_x.ai/session/update") return null;
  const params = value.params;
  if (!params || typeof params !== "object" || params.sessionId !== sessionId) return null;
  const update = params.update;
  if (!update || typeof update !== "object" || update.sessionUpdate !== "turn_completed") return null;
  const id = update.prompt_id;
  if (typeof id !== "string" || !id || id.length > 128) return null;
  const usage = update.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const meta = params._meta && typeof params._meta === "object" ? Number(params._meta.agentTimestampMs) : 0;
  const ts = plausibleTimestamp(meta, stamp) ? meta : stampOfUpdate(value);
  if (!plausibleTimestamp(ts, stamp)) return null;
  const models: Record<string, TokenUsage> = {};
  const rawModels = usage.modelUsage && typeof usage.modelUsage === "object" && !Array.isArray(usage.modelUsage) ? usage.modelUsage : {};
  for (const [name, raw] of Object.entries(rawModels).slice(0, 16)) {
    const model = grokTokenFields(raw);
    const key = uiString(name, 64);
    if (model && key) models[key] = model;
  }
  if (!Object.keys(models).length) {
    const totals = grokTokenFields(usage);
    if (!totals) return null;
    models.grok = totals;
  }
  return { id, ts, models };
}
// One entry per updates.jsonl, kept in the prev file: how far it has been read
// and what its turns added up to, so a pass reads only new bytes.
export type GrokFileEntry = {
  ino: number; offset: number; skip: boolean; turns: number; ids: string[];
  lifetime: Record<string, TokenUsage>; days: Record<string, Record<string, number>>;
  dayUsage?: Record<string, Record<string, TokenUsage>>;
};
export function emptyGrokFileEntry(ino = 0): GrokFileEntry {
  return { ino, offset: 0, skip: false, turns: 0, ids: [], lifetime: {}, days: {}, dayUsage: {} };
}
function emptyTokenUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
}
// The prompt_id set spans every file, so a turn is counted in one file only.
// Grok's docs say /fork starts from a copy of the conversation. Whether that
// copies the parent's turn records, and under which sessionId, is not
// verified. Each file keeps the ids of its last MAX_GROK_TURN_IDS turns.
function addGrokTurn(entry: GrokFileEntry, turn: GrokTurn, seen: Set<string>, keepDays: Set<string>): void {
  const id = Bun.hash(turn.id).toString(36);
  if (seen.has(id)) return;
  seen.add(id);
  entry.ids.push(id);
  if (entry.ids.length > MAX_GROK_TURN_IDS) entry.ids.splice(0, entry.ids.length - MAX_GROK_TURN_IDS);
  entry.turns++;
  const day = localDayKey(turn.ts);
  for (const [name, usage] of Object.entries(turn.models)) {
    const model = entry.lifetime[name] || Object.keys(entry.lifetime).length < MAX_GROK_FILE_MODELS ? name : "other";
    addTokenUsage(entry.lifetime[model] ||= emptyTokenUsage(), usage);
    if (!keepDays.has(day)) continue;
    const models = entry.days[day] ||= {};
    models[model] = (models[model] || 0) + tokenBurn(usage);
    const usageModels = (entry.dayUsage ||= {})[day] ||= {};
    addTokenUsage(usageModels[model] ||= emptyTokenUsage(), usage);
  }
}
// Folds the complete lines of a chunk read at entry.offset and returns the
// bytes consumed. A trailing partial line is left for the next read, so a line
// Grok is still writing is read whole later. A line longer than
// MAX_GROK_TURN_LINE is dropped without being buffered, across reads if needed.
export function foldGrokTurnsChunk(entry: GrokFileEntry, chunk: Buffer, sessionId: string, seen: Set<string>, dayKeys: string[], stamp = now): number {
  const keepDays = new Set(dayKeys);
  let position = 0;
  if (entry.skip) {
    const newline = chunk.indexOf(10);
    if (newline < 0) return chunk.length;
    position = newline + 1;
    entry.skip = false;
  }
  let hit = chunk.indexOf(GROK_TURN_NEEDLE, position);
  while (position < chunk.length) {
    const newline = chunk.indexOf(10, position);
    if (newline < 0) {
      if (chunk.length - position <= MAX_GROK_TURN_LINE) return position;
      entry.skip = true;
      return chunk.length;
    }
    if (hit >= 0 && hit < position) hit = chunk.indexOf(GROK_TURN_NEEDLE, position);
    if (hit >= 0 && hit < newline && newline - position <= MAX_GROK_TURN_LINE) {
      const turn = grokTurnFromUpdate(parseJsonBounded(chunk.toString("utf8", position, newline), 2048, 12), sessionId, stamp);
      if (turn) addGrokTurn(entry, turn, seen, keepDays);
    }
    position = newline + 1;
  }
  return position;
}
type GrokReadBudget = { bytes: number; deadline: number; buffer: Buffer | null };
function readGrokUpdates(path: string, entry: GrokFileEntry, sessionId: string, seen: Set<string>, budget: GrokReadBudget, dayKeys: string[]): void {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    // Replaced or truncated since the lstat: the next pass starts it again.
    if (!opened.isFile() || opened.ino !== entry.ino || opened.size < entry.offset) return;
    const buffer = budget.buffer ||= Buffer.allocUnsafe(GROK_READ_CHUNK);
    while (entry.offset < opened.size && budget.bytes > 0 && performance.now() < budget.deadline) {
      const bytes = readSync(fd, buffer, 0, Math.min(buffer.byteLength, opened.size - entry.offset, budget.bytes), entry.offset);
      if (bytes <= 0) break;
      budget.bytes -= bytes;
      const consumed = foldGrokTurnsChunk(entry, buffer.subarray(0, bytes), sessionId, seen, dayKeys);
      entry.offset += consumed;
      if (!consumed) break;
    }
  } catch {}
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
// A resumed old session keeps its old id, so recency is the file's mtime.
export function newestGrokFiles<T extends { mtimeMs: number }>(files: T[], keep = MAX_GROK_USAGE_SESSIONS): T[] {
  return files.slice().sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, keep);
}
function grokUsageNumbers(value: any, keys: string[]): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length <= keys.length && keys.every(key => Number.isFinite(value[key]) && value[key] >= 0);
}
function grokModelMap(value: any, check: (item: any) => boolean): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_GROK_FILE_MODELS + 1 && entries.every(([name, item]) => !!name && uiString(name, 64) === name && check(item));
}
const TOKEN_USAGE_KEYS = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"];
// Anything out of shape drops the entry, and the file is read again from the
// start rather than trusted.
export function grokEntryFromPrev(raw: any): GrokFileEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  if (!count(raw.ino) || !count(raw.offset) || !count(raw.turns) || typeof raw.skip !== "boolean" || typeof raw.ids !== "string") return null;
  const ids = raw.ids ? raw.ids.split(",") : [];
  if (ids.length > MAX_GROK_TURN_IDS || !ids.every((id: string) => /^[0-9a-z]{1,16}$/.test(id))) return null;
  if (!grokModelMap(raw.lifetime, item => grokUsageNumbers(item, TOKEN_USAGE_KEYS))) return null;
  if (!raw.days || typeof raw.days !== "object" || Array.isArray(raw.days)) return null;
  const days = Object.entries(raw.days);
  if (days.length > 62 || !days.every(([day, models]) => /^\d{4}-\d{2}-\d{2}$/.test(day)
    && grokModelMap(models, burn => Number.isFinite(burn) && burn >= 0))) return null;
  let dayUsage: Record<string, Record<string, TokenUsage>> = {};
  if (raw.dayUsage !== undefined) {
    if (!raw.dayUsage || typeof raw.dayUsage !== "object" || Array.isArray(raw.dayUsage)) return null;
    const usageDays = Object.entries(raw.dayUsage);
    if (usageDays.length > 62 || !usageDays.every(([day, models]) => /^\d{4}-\d{2}-\d{2}$/.test(day)
      && grokModelMap(models, item => grokUsageNumbers(item, TOKEN_USAGE_KEYS)))) return null;
    dayUsage = raw.dayUsage;
  }
  return { ino: raw.ino, offset: raw.offset, skip: raw.skip, turns: raw.turns, ids, lifetime: raw.lifetime, days: raw.days, dayUsage };
}
function grokUsageFilesFromPrev(raw: any): Map<string, GrokFileEntry> {
  const out = new Map<string, GrokFileEntry>();
  if (!raw || typeof raw !== "object" || raw.v !== GROK_USAGE_VERSION || !raw.files || typeof raw.files !== "object") return out;
  for (const [path, value] of Object.entries(raw.files).slice(0, MAX_GROK_USAGE_SESSIONS)) {
    const entry = grokEntryFromPrev(value);
    if (entry) out.set(path, entry);
  }
  return out;
}
// Entries arrive newest first and are kept up to the node budget. Days
// outside the heat window are dropped, lifetime keeps everything.
export function grokUsageFilesForPrev(files: Array<[string, GrokFileEntry]>, dayKeys: string[]): { v: string; files: Record<string, any> } {
  const keepDays = new Set(dayKeys);
  const out: Record<string, any> = {};
  let nodes = 3;
  for (const [path, entry] of files) {
    const days: Record<string, Record<string, number>> = {};
    let size = 8 + Object.keys(entry.lifetime).length * 5;
    for (const [day, models] of Object.entries(entry.days)) {
      if (!keepDays.has(day)) continue;
      days[day] = models;
      size += 1 + Object.keys(models).length;
    }
    const dayUsage: Record<string, Record<string, TokenUsage>> = {};
    for (const [day, models] of Object.entries(entry.dayUsage || {})) {
      if (!keepDays.has(day)) continue;
      dayUsage[day] = models;
      size += 1 + Object.keys(models).length * 5;
    }
    const hasDayUsage = Object.keys(dayUsage).length > 0;
    if (hasDayUsage) size += 1;
    if (nodes + size > MAX_GROK_PREV_NODES) break;
    nodes += size;
    out[path] = {
      ino: entry.ino, offset: entry.offset, skip: entry.skip, turns: entry.turns,
      ids: entry.ids.join(","), lifetime: entry.lifetime, days,
      ...(hasDayUsage ? { dayUsage } : {}),
    };
  }
  return { v: GROK_USAGE_VERSION, files: out };
}
function localUsageRecord(fields: {
  name: string; todayPrompts: number; todaySessions: number; todayTotalTokens: number;
  totalPrompts: number; totalSessions: number;
  modelUsage: Record<string, TokenUsage>; todayTokensByModel: Record<string, number>;
  todayModelUsage?: Record<string, TokenUsage>;
  recentDays: Array<{ date: string; messageCount: number }>;
}): any {
  return normalizeUsage({
    name: fields.name, ready: true, tierLabel: "local", limits: [],
    usageStatusText: LOCAL_USAGE_STATUS,
    todayPrompts: fields.todayPrompts, todaySessions: fields.todaySessions, todayTotalTokens: fields.todayTotalTokens,
    totalPrompts: fields.totalPrompts, totalSessions: fields.totalSessions, updatedAt: now,
    modelUsage: fields.modelUsage, todayTokensByModel: fields.todayTokensByModel, todayModelUsage: fields.todayModelUsage,
    recentDays: fields.recentDays,
  });
}
// Each pass sums the per-file entries again, so a new local day needs no
// cache key. HARD REFRESH has nothing to bypass here: every new byte is read.
function grokLocalUsage(): any | null {
  const base = process.env.GROK_HOME || join(HOME, ".grok");
  const root = join(base, "sessions");
  // Session ids are UUIDv7, so the highest names are the newest sessions,
  // whatever order the filesystem lists them in. The newest by name across
  // every group are lstat'd, then ordered by mtime. A resumed session older
  // than the newest MAX_GROK_USAGE_CANDIDATES by name is not seen.
  const named: Array<{ groupPath: string; name: string }> = [];
  for (const group of ls(root).slice(0, MAX_COLLECTION_ITEMS)) {
    const groupPath = join(root, group);
    try { const state = lstatSync(groupPath); if (state.isSymbolicLink() || !state.isDirectory()) continue; } catch { continue; }
    const names = ls(groupPath).filter(name => cleanSessionId(name) === name).sort().reverse().slice(0, MAX_GROK_USAGE_CANDIDATES);
    for (const name of names) named.push({ groupPath, name });
  }
  named.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const candidates: Array<{ path: string; sessionId: string; ino: number; size: number; mtimeMs: number }> = [];
  for (const { groupPath, name } of named.slice(0, MAX_GROK_USAGE_CANDIDATES)) {
    const path = join(groupPath, name, "updates.jsonl");
    try {
      const state = lstatSync(path);
      if (state.isSymbolicLink() || !state.isFile()) continue;
      candidates.push({ path, sessionId: name, ino: state.ino, size: state.size, mtimeMs: state.mtimeMs });
    } catch { continue; }
  }
  if (!candidates.length) return null;
  const files = newestGrokFiles(candidates);
  const cached = grokUsageFilesFromPrev(prev.grokUsageFiles);
  const entries: Array<[string, GrokFileEntry]> = files.map(file => {
    const entry = cached.get(file.path);
    // A new inode or a shorter file is a replaced or truncated session.
    return [file.path, entry && entry.ino === file.ino && entry.offset <= file.size ? entry : emptyGrokFileEntry(file.ino)];
  });
  const seen = new Set<string>();
  for (const [, entry] of entries) for (const id of entry.ids) seen.add(id);
  const dayKeys = heatDays.map(localDayKey);
  const budget: GrokReadBudget = { bytes: MAX_GROK_READ_BYTES, deadline: performance.now() + MAX_GROK_READ_MS, buffer: null };
  files.forEach((file, index) => {
    const entry = entries[index][1];
    if (file.size > entry.offset && budget.bytes > 0) readGrokUpdates(file.path, entry, file.sessionId, seen, budget, dayKeys);
  });
  currentGrokUsageFiles = grokUsageFilesForPrev(entries, dayKeys);
  const today = localDayKey(now);
  const modelUsage: Record<string, TokenUsage> = {};
  const todayTokensByModel: Record<string, number> = {};
  const todayModelUsage: Record<string, TokenUsage> = {};
  const daily = new Map<string, number>();
  let sessions = 0, todaySessions = 0;
  for (const [, entry] of entries) {
    if (!entry.turns) continue;
    sessions++;
    for (const [model, usage] of Object.entries(entry.lifetime)) addTokenUsage(modelUsage[model] ||= emptyTokenUsage(), usage);
    for (const [day, models] of Object.entries(entry.days)) {
      for (const [model, burn] of Object.entries(models)) {
        daily.set(day, (daily.get(day) || 0) + burn);
        if (day === today) todayTokensByModel[model] = (todayTokensByModel[model] || 0) + burn;
      }
    }
    for (const [model, usage] of Object.entries(entry.dayUsage?.[today] || {})) {
      addTokenUsage(todayModelUsage[model] ||= emptyTokenUsage(), usage);
    }
    if (Object.values(entry.days[today] || {}).some(burn => burn > 0)) todaySessions++;
  }
  if (!sessions) return null;
  return localUsageRecord({
    name: "Grok",
    todayPrompts: counts.grok?.today || 0, todaySessions, todayTotalTokens: daily.get(today) || 0,
    totalPrompts: counts.grok?.total || 0, totalSessions: sessions,
    modelUsage, todayTokensByModel, todayModelUsage,
    recentDays: dayKeys.map(date => ({ date, messageCount: daily.get(date) || 0 })),
  });
}
const CLAUDE_AUTH_REFRESH_MS = 15 * 60 * 1000;
// One host-wide clock in a shared state file, written before the CLI is
// spawned, so a collector killed mid-refresh still backs off.
const CLAUDE_AUTH_REFRESH_FILE = "claude-auth-refresh.json";
// The CLI refresh runs from the wallpaper collector only, the same one-writer
// rule as GitHub and FLEET, and HARD REFRESH does not bypass the 15 minutes:
// forcing skips caches, never this limit.
export function claudeRefreshDue(lastAt: number, stamp: number, expired: boolean, instance: string): boolean {
  if (!expired || instance === "overlay") return false;
  // Keep the 15-minute floor on small backward clock steps (e.g. NTP slews),
  // but do not stay locked out indefinitely if a corrupt future timestamp or
  // large clock jump puts lastAt more than one window ahead of stamp.
  return !(lastAt > 0 && Math.abs(stamp - lastAt) < CLAUDE_AUTH_REFRESH_MS);
}
function lastClaudeAuthRefreshAt(directory = STATE_DIR): number {
  const parsed = parseJsonBounded(readRegularFileLimited(join(directory, CLAUDE_AUTH_REFRESH_FILE), 1024) || "", 1024, 4);
  const at = Number(parsed && typeof parsed === "object" ? parsed.attemptedAt : 0);
  return Number.isFinite(at) && at > 0 ? at : 0;
}
let claudeUsageFresh: any = null;

export function claudeOauthExpiredAt(expiresAt: unknown, nowMs = now): boolean {
  const n = Number(expiresAt);
  return Number.isFinite(n) && n > 0 && n <= nowMs;
}

function claudeOauthExpired(): boolean {
  const path = join(process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude"), ".credentials.json");
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (!st.isFile() || st.nlink !== 1 || (uid >= 0 && st.uid !== uid) || (st.mode & 0o077) || st.size > 16_384) return false;
    const buf = Buffer.allocUnsafe(st.size);
    const n = readSync(fd, buf, 0, buf.byteLength, 0);
    const parsed = parseJsonBounded(buf.subarray(0, n).toString("utf8"), 16_384, 8);
    const oauth = parsed && typeof parsed === "object" ? (parsed as any).claudeAiOauth : null;
    if (!oauth || typeof oauth !== "object") return false;
    return claudeOauthExpiredAt(oauth.expiresAt);
  } catch { return false; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}

async function refreshClaudeAuthIfNeeded() {
  try {
    if (!claudeRefreshAllowed()) return;
    if (!FORCE_REFRESH && instanceId() === "overlay") return;
    const expired = claudeOauthExpired();
    if (!FORCE_REFRESH && !expired) return;
    if (expired) {
      if (!claudeRefreshDue(lastClaudeAuthRefreshAt(), now, expired, instanceId())) return;
      const claude = Bun.which("claude");
      if (!claude) return;
      if (!writePrivateStateFile(STATE_DIR, CLAUDE_AUTH_REFRESH_FILE, JSON.stringify({ attemptedAt: now }) + "\n")) return;
      await run([claude, "-p", "ping", "--max-turns", "0", "--output-format", "json"], 12_000);
    }
    const omarchyPath = process.env.OMARCHY_PATH || "/usr/share/omarchy";
    const collector = join(omarchyPath, "bin/omarchy-agent-usage-claude");
    if (!existsSync(collector)) return;
    // Omarchy 4.5 collectors load their shared module from $OMARCHY_PATH and die
    // with a KeyError when it is unset, which would leave the limits stale.
    const text = await run([collector, "--limits-only"], 8_000, undefined, { ...process.env, OMARCHY_PATH: omarchyPath } as Record<string, string>);
    const parsed = parseJsonBounded(text, 4000, 12);
    if (parsed && typeof parsed === "object" && parsed.id === "claude") claudeUsageFresh = parsed;
  } catch {}
}

// Grok publishes no usage cache the way Claude and Codex do: Omarchy ships no
// collector for it, it bills credits rather than rate-limit windows, and
// `/usage` opens billing in a browser. What it does keep on disk is one
// directory per session with a signals.json, so the desk reports the part that
// is real — prompts, sessions and the models used — and says plainly that the
// rest is not published locally rather than drawing an empty limit bar.
export function grokSessionUsage(base: string): { sessions: number; todaySessions: number; models: string[]; modelSessions: Record<string, number> } {
  const models = new Set<string>();
  const modelSessions: Record<string, number> = {};
  let sessions = 0, todaySessions = 0, scanned = 0;
  // Capped like every other provider walk: an uncapped listing does an lstat,
  // a .cwd read and a history tail per directory, every tick.
  for (const dir of ls(join(base, "sessions")).slice(0, MAX_COLLECTION_ITEMS)) {
    const group = join(base, "sessions", dir);
    try { const state = lstatSync(group); if (state.isSymbolicLink() || !state.isDirectory()) continue; } catch { continue; }
    for (const entry of ls(group)) {
      if (!cleanSessionId(entry) || scanned >= MAX_COLLECTION_ITEMS) continue;
      const sessionDir = join(group, entry);
      try { const state = lstatSync(sessionDir); if (state.isSymbolicLink() || !state.isDirectory()) continue; } catch { continue; }
      scanned++; sessions++;
      const summary = readJson(join(sessionDir, "summary.json"));
      const active = Date.parse(uiString(summary?.last_active_at || summary?.updated_at, 64));
      if (Number.isFinite(active) && active >= todayStart) todaySessions++;
      const model = uiString(summary?.current_model_id, 64);
      if (model && (models.has(model) || models.size < 8)) {
        models.add(model);
        modelSessions[model] = (modelSessions[model] || 0) + 1;
      }
    }
  }
  return { sessions, todaySessions, models: [...models], modelSessions };
}
function grokUsage() {
  const base = process.env.GROK_HOME || join(HOME, ".grok");
  if (!existsSync(base)) return null;
  const { sessions, todaySessions, modelSessions } = grokSessionUsage(base);
  const prompts = counts.grok || { today: 0, week: 0, total: 0 };
  return normalizeUsage({
    name: "Grok",
    ready: true,
    tierLabel: "",
    todayPrompts: prompts.today,
    totalPrompts: prompts.total,
    todaySessions,
    totalSessions: sessions,
    // No token totals and no rate-limit windows exist on disk. Reporting zeros
    // as if they were measurements is the thing to avoid here.
    limits: [],
    // No tokens to weigh models by, so the breakdown counts sessions instead.
    modelSessions,
    usageStatusText: "credits, not rate-limit windows \u2014 run /usage in Grok for the balance",
  });
}
function agentsUsage() {
  // Omarchy's own agents plugin caches rate limits + token usage here; reuse it when present.
  // Every field is normalized to what the cards display: two individually valid
  // caches could otherwise push the aggregate snapshot over its node budget and
  // blank the desk, and 256 x 8 MiB files was a plausible 2 GiB read per tick.
  const dir = join(XDG_STATE, "omarchy/agents/usage");
  const out: Record<string, any> = {};
  for (const f of ls(dir).filter(name => name.endsWith(".json")).sort().slice(0, MAX_USAGE_FILES)) {
    const text = read(join(dir, f), MAX_USAGE_FILE_BYTES);
    const j = text === null ? null : parseJsonBounded(text, 4000, 12);
    if (!j || typeof j !== "object") continue;
    const key = uiString(f.replace(/\.json$/, ""), 32);
    if (!key) continue;
    out[key] = key === "claude" && claudeUsageFresh ? normalizeUsage(claudeUsageFresh) : normalizeUsage(j);
  }
  // Omarchy does not ship a grok collector. Fill that row from local session
  // files. Never write into Omarchy's usage directory, and never replace a
  // record Omarchy already produced.
  if (!out.grok) {
    const grok = grokLocalUsage() || grokUsage();
    if (grok) out.grok = withGrokObservedLimits(grok);
  }
  // Same rule: a real Omarchy cache always wins over what we can infer.
  if (!out.opencode) { const oc = opencodeUsage(); if (oc) out.opencode = normalizeUsage(oc); }
  if (!out.muse) { const mu = museUsageFromRows(museUsageRows); if (mu) out.muse = normalizeUsage(mu); }
  return out;
}

// External roster data is presentation-only: never merge it into local sessions.
const MAX_REMOTE_ROSTER_BYTES = 256 * 1024;
type RemoteAttention = "blocked" | "waiting" | "done";
export type RemoteRoster = {
  state: "ok" | "stale" | "unavailable";
  fetchedAt: number;
  counts: { busy: number; idle: number; offline: number };
  needsYou: { id: string; name: string; lastLine: string; attention: RemoteAttention }[];
  overflow: number;
  // Where this operator's own view of those agents lives, if they have one.
  workspace?: number;
};
function unavailableRoster(): RemoteRoster {
  return { state: "unavailable", fetchedAt: 0, counts: { busy: 0, idle: 0, offline: 0 }, needsYou: [], overflow: 0 };
}
// A remote agent has no window on this machine, so there is nothing here for a
// click to focus — unless the operator has built their own view of those agents
// and says which workspace it is on. Unset, which is the default, keeps the card
// inert; the desk never guesses, and never learns what that view contains.
export function remoteWorkspace(value = process.env.INFOMARCHY_REMOTE_WORKSPACE): number | undefined {
  return typeof value === "string" && /^[1-9][0-9]?$/.test(value) ? Number(value) : undefined;
}
export function parseRemoteRoster(text: string, mtime: number, stamp = Date.now()): RemoteRoster {
  if (Buffer.byteLength(text, "utf8") > MAX_REMOTE_ROSTER_BYTES) return unavailableRoster();
  const doc = parseJsonBounded(text);
  if (!doc || doc.v !== 1 || !Array.isArray(doc.agents)) return unavailableRoster();
  const parsedTime = typeof doc.fetchedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(doc.fetchedAt)
    ? Date.parse(doc.fetchedAt) : NaN;
  const fetchedAt = Number.isFinite(parsedTime) && parsedTime >= 946_684_800_000 && parsedTime <= stamp + 60_000 ? parsedTime : mtime;
  const result: RemoteRoster = { ...unavailableRoster(), state: stamp - fetchedAt > 300_000 ? "stale" : "ok", fetchedAt };
  const seen = new Set<string>();
  const rank = { blocked: 0, waiting: 1, done: 2 };
  for (const row of doc.agents.slice(0, 100)) {
    if (!row || typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(row.id) || seen.has(row.id)) continue;
    if (row.status !== "busy" && row.status !== "idle" && row.status !== "offline") continue;
    // First ingested row owns the id; a rejected status does not reserve it.
    seen.add(row.id);
    result.counts[row.status as keyof RemoteRoster["counts"]]++;
    if (row.attention !== "blocked" && row.attention !== "waiting" && row.attention !== "done") continue;
    result.needsYou.push({ id: row.id, name: uiString(row.name, 64), lastLine: safePrompt(row.lastLine), attention: row.attention });
  }
  result.needsYou.sort((a, b) => rank[a.attention] - rank[b.attention]);
  result.overflow = Math.max(0, result.needsYou.length - 4);
  result.needsYou = result.needsYou.slice(0, 4);
  return result;
}
export function readRemoteRoster(path = process.env.INFOMARCHY_REMOTE_ROSTER, stamp = Date.now()): RemoteRoster | undefined {
  if (!path) return undefined;
  const workspace = remoteWorkspace();
  const withWorkspace = (roster: RemoteRoster): RemoteRoster => workspace ? { ...roster, workspace } : roster;
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "") ? undefined : withWorkspace(unavailableRoster());
  }
  const text = readRegularFileLimited(path, MAX_REMOTE_ROSTER_BYTES);
  return withWorkspace(text === null ? unavailableRoster() : parseRemoteRoster(text, stat.mtimeMs, stamp));
}

// ---------------------------------------------------------------- main
export function prepareSnapshot(value: unknown): { sanitized: any; payload: string } {
  // sanitizeForUi caps depth at 12 and every collection, so an input that
  // passed its own bounds but sits deeper inside the snapshot (a 22-level
  // object smuggled in as a pid) can no longer trip the budget check into
  // replacing the whole desk with an error frame.
  let sanitized = sanitizeForUi(value);
  // Optional remote data must never turn a valid local desk into an error frame.
  const overBudget = () => !structureWithinBudget(sanitized, MAX_JSON_NODES, MAX_JSON_DEPTH) || Buffer.byteLength(JSON.stringify(sanitized), "utf8") > MAX_SNAPSHOT_BYTES;
  for (const optional of ["modelServers", "shortcutHint", "hermesHosts", "remoteRoster", "tasks"]) {
    if (sanitized?.ai?.[optional] !== undefined && overBudget()) delete sanitized.ai[optional];
  }
  if (!structureWithinBudget(sanitized, MAX_JSON_NODES, MAX_JSON_DEPTH)) throw new Error("snapshot structure exceeded budget");
  const payload = JSON.stringify(sanitized);
  if (Buffer.byteLength(payload, "utf8") > MAX_SNAPSHOT_BYTES) throw new Error("snapshot exceeded byte budget");
  return { sanitized, payload };
}
function framePreparedPayload(payload: string): string {
  const lines: string[] = [];
  for (let offset = 0; offset < payload.length; offset += OUTPUT_FRAME_CHARS) {
    lines.push(JSON.stringify({ v: 1, type: "chunk", data: payload.slice(offset, offset + OUTPUT_FRAME_CHARS) }));
  }
  lines.push(JSON.stringify({ v: 1, type: "end", chars: payload.length }));
  return lines.join("\n") + "\n";
}
export function frameSnapshot(value: unknown): string {
  return framePreparedPayload(prepareSnapshot(value).payload);
}

function protocolError(message: string): string {
  return JSON.stringify({ v: 1, type: "error", message: uiString(message, 160) }) + "\n";
}

function demoSnapshot(stamp = Date.now()) {
  const dayStarts = localDayStarts(stamp, 7);
  const cells = Array.from({ length: 168 }, (_, index) => {
    const hour = index % 24;
    const day = Math.floor(index / 24);
    const n = ((hour + day * 3) % 11 === 0) ? 7 : ((hour + day) % 5 === 0 ? 3 : (hour > 8 && hour < 19 ? 1 : 0));
    return [n, n ? (index % 3 === 0 ? { claude: n } : index % 3 === 1 ? { codex: n } : { opencode: n }) : {}];
  });
  const githubCells = Array.from({ length: 168 }, (_, index) => {
    const hour = index % 24, day = Math.floor(index / 24);
    if (hour < 7 || hour > 22) return [0, {}, {}];
    const commits = (hour + day * 5) % 4 === 0 ? 4 + ((hour * 7 + day) % 5) : (hour + day) % 3 === 0 ? 1 : 0;
    const kinds: Record<string, number> = {};
    if (commits) kinds.commit = commits;
    if ((hour + day * 2) % 9 === 0) kinds.pr = 1;
    if ((hour * 3 + day) % 11 === 0) kinds.review = 2;
    if ((hour + day * 7) % 13 === 0) kinds.issue = 1;
    if ((hour * 5 + day) % 10 === 0) kinds.comment = 1;
    const total = Object.values(kinds).reduce((sum, n) => sum + n, 0);
    const repos: Record<string, number> = total ? (index % 3 === 0 ? { "demo/atlas": total } : index % 3 === 1 ? { "demo/orbit": total } : { "demo/beacon": total }) : {};
    return [total, kinds, repos];
  });
  const githubCounts: Record<string, { today: number; week: number }> = {};
  githubCells.forEach((cell, index) => {
    for (const [kind, n] of Object.entries(cell[1] as Record<string, number>)) {
      const entry = githubCounts[kind] || (githubCounts[kind] = { today: 0, week: 0 });
      entry.week += n;
      if (Math.floor(index / 24) === 6 && index % 24 <= new Date(stamp).getHours()) entry.today += n;
    }
  });
  const github = { state: "ok", login: "demo", fetchedAt: stamp - 90_000, coverage: "complete", coveredFrom: dayStarts[0], error: "", days: dayStarts, cells: githubCells, counts: githubCounts };
  const gitea = {
    ...github,
    cells: githubCells.map(cell => {
      const kinds = { ...(cell[1] as Record<string, number>) };
      if (kinds.commit) { kinds.push = kinds.commit; delete kinds.commit; }
      return [cell[0], kinds, cell[2]];
    }),
    counts: Object.fromEntries(Object.entries(githubCounts).map(([kind, count]) => [kind === "commit" ? "push" : kind, count])),
  };
  const sessions = [
    {
      provider: "codex", pid: 42421, cwd: "~/Code/atlas", project: "atlas", startedAt: stamp - 38 * 60_000,
      uptimeSec: 38 * 60, session: "demo-codex-session", sessionIds: ["demo-codex-session"], busy: true,
      topic: "Hardening atomic state persistence", topicAt: stamp - 90_000,
      window: { address: "0xd001", title: "Implementing bounded snapshot transport", class: "com.mitchellh.ghostty", workspace: 2 },
      resources: { cpuPct: 18.4, rss: 912_261_120, processes: 7, gpuMemory: null },
      repoRoot: "~/Code/atlas", git: { branch: "release/dashboard", dirty: 4, staged: 1, untracked: 1, files: ["collector.ts", "InfoView.qml", "tests/dashboard.test.ts", "README.md"], ahead: 2, behind: 0, conflicts: 0 }, attention: "",
      attentionReason: "", attentionAction: "", attentionDetail: "",
      hosts: [{ kind: "tmux", label: "tmux build:2.0", session: "build", window: "2", pane: "0", paneId: "%4", attached: true }],
      changes: { fingerprint: "atlas-demo-2", count: 4, staged: 1, untracked: 1, files: ["collector.ts", "InfoView.qml", "tests/dashboard.test.ts", "README.md"], testFiles: 1, additions: 186, deletions: 24, head: "a11a5d00", headShort: "a11a5d0", commitSubject: "feat: add operations intelligence", committedAt: stamp - 12 * 60_000 },
      ci: { state: "in_progress", name: "test", headSha: "a11a5d00", updatedAt: new Date(stamp - 2 * 60_000).toISOString(), checkedAt: stamp },
    },
    {
      provider: "claude", pid: 42463, cwd: "~/Code/orbit", project: "orbit", startedAt: stamp - 74 * 60_000,
      uptimeSec: 74 * 60, session: "demo-claude-session", sessionIds: ["demo-claude-session"], busy: false,
      topic: "Reviewing plugin submission checks", topicAt: stamp - 4 * 60_000,
      window: { address: "0xd002", title: "Waiting for marketplace review", class: "kitty", workspace: 4 },
      resources: { cpuPct: 2.1, rss: 604_241_920, processes: 5, gpuMemory: null },
      repoRoot: "~/Code/orbit", git: { branch: "main", dirty: 0, staged: 0, untracked: 0, files: [], ahead: 0, behind: 0, conflicts: 0 }, attention: "waiting",
      attentionReason: "waiting for your permission", attentionAction: "answer", attentionDetail: "Waiting for marketplace review approval",
      hosts: [{ kind: "boomux", label: "Boomux release / reviewer", workspace: "release", shell: "reviewer", shellId: "demo-boomux-shell", runId: "demo-boomux-run" }],
      changes: { fingerprint: "orbit-demo-1", count: 0, staged: 0, untracked: 0, files: [], testFiles: 0, additions: 0, deletions: 0, head: "0b17cafe", headShort: "0b17caf", commitSubject: "security: pass marketplace review", committedAt: stamp - 48 * 60_000 },
      ci: { state: "success", name: "validate", headSha: "0b17cafe", updatedAt: new Date(stamp - 44 * 60_000).toISOString(), checkedAt: stamp },
    },
    {
      provider: "opencode", pid: 42511, cwd: "~/Code/beacon", project: "beacon", startedAt: stamp - 16 * 60_000,
      uptimeSec: 16 * 60, session: "demo-opencode-session", sessionIds: ["demo-opencode-session"], busy: true,
      topic: "Building interactive model controls", topicAt: stamp - 45_000,
      window: { address: "0xd003", title: "Local AI model controls", class: "Alacritty", workspace: 6 },
      resources: { cpuPct: 9.7, rss: 486_539_264, processes: 4, gpuMemory: 1_288_490_188 },
      repoRoot: "~/Code/beacon", git: { branch: "feat/local-ai", dirty: 2, staged: 0, untracked: 1, files: ["LocalAi.qml", "local-ai.test.ts"], ahead: 1, behind: 0, conflicts: 0 }, attention: "",
      attentionReason: "", attentionAction: "", attentionDetail: "",
      hosts: [{ kind: "herdr", label: "Herdr w2 / w2:t3 / w2:p7", workspaceId: "w2", tabId: "w2:t3", paneId: "w2:p7" }],
      changes: { fingerprint: "beacon-demo-3", count: 2, staged: 0, untracked: 1, files: ["LocalAi.qml", "local-ai.test.ts"], testFiles: 1, additions: 94, deletions: 8, head: "bea00ace", headShort: "bea00ac", commitSubject: "feat: control local models", committedAt: stamp - 35 * 60_000 },
      ci: { state: "failure", name: "qml-check", headSha: "bea00ace", updatedAt: new Date(stamp - 8 * 60_000).toISOString(), checkedAt: stamp },
    },
  ];
  const promptSeeds = [
    ["codex", "atlas", "Verify atomic state writes and output limits", "demo-codex-session"],
    ["claude", "orbit", "Review the marketplace submission checklist", "demo-claude-session"],
    ["opencode", "beacon", "Add selectable local model controls", "demo-opencode-session"],
    ["codex", "atlas", "Make activity details follow the pointer", "closed-demo-session"],
    ["claude", "orbit", "Audit desktop layout at 1920 by 1080", "closed-demo-session-2"],
    ["opencode", "beacon", "Test prompt search and smooth scrolling", "closed-demo-session-3"],
    ["codex", "atlas", "Summarize each live session topic", "demo-codex-session"],
    ["claude", "orbit", "Keep every dashboard module removable", "demo-claude-session"],
    ["opencode", "beacon", "Persist the right column card order", "demo-opencode-session"],
    ["codex", "atlas", "Show cached external connectivity data", "closed-demo-session-4"],
  ];
  const recent = promptSeeds.map((entry, index) => ({
    provider: entry[0], project: `~/Code/${entry[1]}`, text: entry[2], session: entry[3], ts: stamp - index * 7 * 60_000,
    activityCell: activityCellIndex(stamp - index * 7 * 60_000, dayStarts),
    live: index < 3 || index === 6 || index === 7 || index === 8,
    window: index % 3 === 0 ? { address: "0xd001", workspace: 2 } : index % 3 === 1 ? { address: "0xd002", workspace: 4 } : { address: "0xd003", workspace: 6 },
  }));
  return {
    ts: stamp, hyprLua: true, host: "omarchy-demo", user: "alex",
    machine: {
      cpu: { pct: 27.4, load: [1.18, 0.92, 0.76], cores: 16 },
      mem: { total: 34_359_738_368, used: 15_246_073_856, pct: 44.4, swapTotal: 8_589_934_592, swapUsed: 0 },
      disks: [{ mount: "/", size: 1_999_844_147_200, used: 816_043_786_240, avail: 1_183_800_360_960, pct: 40.8 }],
      net: { dev: "wlan0", wireless: true, ssid: "Omarchy Lab", signal: -47, addr: "192.0.2.15", rxRate: 2_420_000, txRate: 386_000 },
      ping: { host: "1.1.1.1", label: "cloudflare", ms: 18.6, ok: true }, battery: null,
      gpu: { name: "NVIDIA RTX 4070", util: 31, memUsed: 3_006_477_312, memTotal: 12_884_901_888, temp: 49 },
      temp: 52, uptime: 186_300, externalIp: "203.0.113.42",
    },
    containers: {
      present: true, engine: "docker", up: 3, total: 4,
      items: [
        { id: "a1b2c3d4e5f6", name: "lab-search-1", label: "search", service: "search", project: "lab", image: "searxng:latest", state: "running", running: true, health: "healthy" },
        { id: "b2c3d4e5f6a1", name: "lab-proxy-1", label: "proxy", service: "proxy", project: "lab", image: "traefik:v3", state: "running", running: true, health: "healthy" },
        { id: "c3d4e5f6a1b2", name: "lab-db-1", label: "db", service: "db", project: "lab", image: "postgres:16", state: "running", running: true, health: "healthy" },
        { id: "d4e5f6a1b2c3", name: "lab-worker-1", label: "worker", service: "worker", project: "lab", image: "lab-worker", state: "exited", running: false, health: "" },
      ],
    },
    ai: {
      sessions, projects: projectHealth(sessions), workspaces: workspaceGroups(sessions), attention: [sessions[1]], collisions: [],
      counts: { claude: { today: 18, week: 96, total: 640 }, codex: { today: 27, week: 144, total: 1102 }, opencode: { today: 11, week: 51, total: 214 } },
      providers: {
        claude: { present: true, prompts: 640 }, codex: { present: true, prompts: 1102, threadCount: 37 },
        grok: { present: true, sessions: 9 },
        grokBot: { present: true, sessions: 4, unread: 1, awaiting: 0, bots: [] },
        opencode: { present: true, prompts: 214, sessions: 12 },
        ollama: { present: true, up: true, loaded: [{ name: "qwen3:8b", vram: 6_442_450_944 }], models: [
          { name: "qwen3:8b", size: 5_200_000_000, parameterSize: "8.2B", quantization: "Q4_K_M" },
          { name: "gemma3:4b", size: 3_300_000_000, parameterSize: "4.3B", quantization: "Q4_K_M" },
        ], modelCount: 2 },
      },
      usage: {
        claude: { name: "Claude", ready: true, tierLabel: "Max", todayPrompts: 18, todayTotalTokens: 184_000, limits: [{ label: "SESSION", percent: 0.46, resetsAt: new Date(stamp + 2.1 * 3600_000).toISOString() }, { label: "WEEKLY", percent: 0.61, resetsAt: new Date(stamp + 3.4 * 86400_000).toISOString() }] },
        codex: { name: "Codex", ready: true, tierLabel: "Pro", todayPrompts: 27, todayTotalTokens: 311_000, limits: [{ label: "5-HOUR", percent: 0.38, resetsAt: new Date(stamp + 3.2 * 3600_000).toISOString() }, { label: "7-DAY", percent: 0.54, resetsAt: new Date(stamp + 4.2 * 86400_000).toISOString() }] },
      },
      heatmap: { start: dayStarts[0], days: dayStarts, cells }, github, gitea, fleet: [], hermesHosts: demoHermesHosts(), recent, recentTruncated: false,
    },
  };
}

// A single writer across the overlay, wallpaper and web publisher. Only the
// local configuration may choose an SSH destination. Never use snapshot.host.
export function sourceCommand(alias: string, force: boolean, usage: boolean): string[] {
  const flags = ["--report", "--id", "bg"];
  if (force) flags.push("--force-refresh");
  if (!alias) return [process.execPath, import.meta.path, ...flags, ...(usage ? ["--usage-visible"] : [])];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(alias)) throw new Error("Invalid SSH alias");
  return ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=4",
    "-oForwardAgent=no", "-oClearAllForwardings=yes", "--", alias,
    'cd "$HOME/.config/omarchy/plugins/nixfred.infomarchy" && ' +
    'PATH="$PATH:$HOME/.bun/bin:$HOME/.local/share/mise/shims:$HOME/.local/bin" INFOMARCHY_SKIP_REFINEMENT=1 bun collector.ts ' + flags.join(" ")];
}

// SSH sessions often have no compositor title. Use the last explicit turn
// marker; an item or token event is evidence of activity, not completion.
export function turnMarker(tail: string, stamp: number) {
  for (const line of tail.split("\n").reverse().slice(0, 64)) {
    if (!line.includes('"event_msg"')) continue;
    const e = parseJsonBounded(line, 2048, 12);
    if (e?.type !== "event_msg") continue;
    const at = Date.parse(e.timestamp);
    if (!Number.isFinite(at) || at > stamp + 5000) continue;
    const type = e.payload?.type;
    if (type === "task_complete") return { state: "done", at };
    if (type === "turn_aborted") return { state: "stopped", at };
    if (["task_started","turn_started","item_started","item_completed","token_count","agent_message"].includes(type))
      return { state: stamp - at < 90000 ? "active" : "recent", at };
  }
  return null;
}

export function recentThreads(sessions: any[], stamp: number, base = process.env.CODEX_HOME || join(HOME, ".codex")) {
  const path = join(base, "state_5.sqlite");
  const rows: any[] = [];
  if (!existsSync(path)) return rows;
  let db: Database | undefined;
  try {
    db = new Database(path, {readonly:true});
    const records = db.query(`SELECT id, rollout_path, cwd, substr(coalesce(nullif(name,''), title),1,512) AS label, updated_at
      FROM threads WHERE archived=0 AND updated_at>=? AND source IN ('vscode','cli')
      ORDER BY updated_at DESC LIMIT 40`).all(Math.floor(stamp / 1000) - 86400) as any[];
    const root = realpathSync(join(base, "sessions")) + "/";
    for (const row of records) {
      const session = cleanSessionId(row.id);
      if (!session || typeof row.rollout_path !== "string" || rolloutSessionId(basename(row.rollout_path)) !== session) continue;
      let file: string;
      try { file = realpathSync(row.rollout_path); } catch { continue; }
      if (!file.startsWith(root)) continue;
      const turn = turnMarker(readHistoryTail(file, 65536) || "", stamp);
      const project = basename(String(row.cwd || ""));
      const at = turn?.at || row.updated_at * 1000;
      const state = turn?.state || "recent";
      const title = safePrompt(row.label);
      rows.push({ provider:"codex", session, project, title, state, at });
      const match = sessions.find(s => s.provider === "codex" && s.session === session);
      if (!match) continue;
      if (!match.topic && title) { match.topic = title; match.topicAt = at; }
      match.turnState = state;
      match.turnAt = at;
      if (state === "active" && !match.attention) match.busy = true;
    }
  } catch {} finally { db?.close(); }
  return rows;
}

export function recordedTasks(codex = join(process.env.CODEX_HOME || join(HOME, ".codex"), "goals_1.sqlite"),
    claude = join(process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude"), "tasks")) {
  const tasks: any[] = [];
  let db: Database | undefined;
  if (existsSync(codex)) try {
    db = new Database(codex, { readonly: true });
    for (const g of db.query("SELECT thread_id, substr(objective,1,512) AS title, status, updated_at_ms FROM thread_goals ORDER BY updated_at_ms DESC LIMIT 60").all() as any[]) {
      tasks.push({ provider: "codex", session: cleanSessionId(g.thread_id), title: safePrompt(g.title),
        state: g.status === "complete" ? "done" : g.status, at: Number(g.updated_at_ms) });
    }
  } catch {} finally { db?.close(); }
  const dirs = ls(claude).slice(0, 512).map(id => {
    try { const s = lstatSync(join(claude, id)); if (s.isDirectory()) return { id, time: s.mtimeMs }; } catch {}
    return null;
  }).filter((s): s is { id: string; time: number } => !!s).sort((a,b) => b.time - a.time);
  for (const { id } of dirs.slice(0, 32)) {
    for (const file of ls(join(claude, id)).filter(n => /^\d+\.json$/.test(n)).slice(-32)) {
      const path = join(claude, id, file);
      const task = parseJsonBounded(read(path, 65536) || "", 1024, 8);
      if (!task?.subject || !["pending", "in_progress", "completed"].includes(task.status)) continue;
      try {
        tasks.push({ provider: "claude", session: cleanSessionId(id), title: safePrompt(task.subject),
          state: task.status === "completed" ? "done" : task.status, at: lstatSync(path).mtimeMs });
      } catch {}
    }
  }
  return tasks.sort((a,b) => b.at - a.at).slice(0, 80);
}

export function taskState(s: any): string {
  if (s.attention === "done") return "done";
  if (s.attention === "blocked" || s.attention === "waiting") return s.attention;
  if (!s.busy && s.turnState === "done") return "done";
  if (!s.busy && s.turnState === "stopped") return "stopped";
  if (s.stale) return "stalled";
  return s.busy ? "working" : "idle";
}

export function reportHistory(previous: any, sessions: any[], stamp: number, tasks: any[] = []) {
  const since = stamp - 7 * 86400000;
  const samples = (previous?.samples || []).filter((s: any) => s.at >= since).slice(-167);
  const hour = Math.floor(stamp / 3600000) * 3600000;
  const bucket = samples.at(-1)?.at === hour ? samples.pop() : { at: hour, peak: 0, requests: 0, completed: 0 };
  const done = new Set<string>(previous?.done || []);
  const completions = (previous?.completions || []).filter((s: any) => s.at >= since);
  let waiting = 0;
  const turns = tasks.filter(t => t.state === "done" && t.session && t.project && t.at >= since)
    .map(t => ({ ...t, turnState: "done", turnAt: t.at }));
  for (const session of [...sessions, ...turns]) {
    const state = taskState(session);
    if (state === "blocked" || state === "waiting") waiting++;
    if (state !== "done") continue;
    const id = JSON.stringify([session.provider, session.session || session.pid, session.turnAt || session.startedAt]);
    if (!done.has(id)) {
      if (!session.turnAt || session.turnAt >= hour) bucket.completed++;
      completions.unshift({ at: session.turnAt || stamp, provider: session.provider, project: session.project });
      done.add(id);
    }
  }
  bucket.peak = Math.max(bucket.peak, sessions.length);
  bucket.requests = Math.max(bucket.requests, waiting);
  samples.push(bucket);
  return { samples, done: [...done].slice(-1024), completions: completions.sort((a: any, b: any) => b.at - a.at).slice(0, 100) };
}

function fetchReport(alias: string) {
  const command = sourceCommand(alias, FORCE_REFRESH, process.argv.includes("--usage-visible"));
  const result = Bun.spawnSync(["/usr/bin/timeout", "-k", "1", "20", ...command], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", maxBuffer: MAX_SNAPSHOT_BYTES + 1024,
  });
  const report = result.exitCode === 0 && result.stdout.length <= MAX_SNAPSHOT_BYTES
    ? parseJsonBounded(result.stdout.toString()) : null;
  if (!report?.machine || !Array.isArray(report.ai?.sessions) || !Number.isFinite(report.ts))
    throw new Error("Collector unavailable");
  return report;
}

function sourceConfig(): { alias: string; fleet?: string } {
  const path = join(STATE_DIR, "source.json");
  if (!existsSync(path)) return { alias: "" };
  const config = parseJsonBounded(readRegularFileLimited(path, 4096) || "", 8, 2);
  if (typeof config?.alias !== "string") throw new Error("Invalid source configuration");
  sourceCommand(config.alias, false, false);
  return config;
}

export function pollDelay(failures: number, active: boolean) {
  return failures ? Math.min(60000, 4000 * 2 ** Math.min(failures, 4)) : active ? 3500 : 12000;
}

function sharedReport(fleet: any[]) {
  const { alias } = sourceConfig();
  const start = Date.now();
  const cached = readJson(join(STATE_DIR, "desk-cache.json"));
  const last = cached?.service?.source === alias ? cached : null;
  const status = readJson(join(STATE_DIR, "collection-status.json"));
  const prior = status?.source === alias ? status : null;
  const store = (file: string, data: any) => {
    if (!writePrivateStateFile(STATE_DIR, file, JSON.stringify(data))) throw new Error("Cannot save collection");
  };
  let report = last;
  if (FORCE_REFRESH || !prior || start >= prior.next || start < prior.at || (!last && !prior.failures)) {
    try { report = fetchReport(alias); } catch { report = null; }
    const at = Date.now();
    const failures = report ? 0 : (prior?.failures || 0) + 1;
    const service = { source: alias, at, elapsed: at - start, failures, totalFailures: (prior?.totalFailures || 0) + Number(!report),
      next: at + pollDelay(failures, !!report?.ai.sessions.length), success: report ? at : prior?.success || 0 };
    if (report) {
      const old = readJson(join(STATE_DIR, "work-history.json"));
      const history = reportHistory(old?.source === alias ? old : null, report.ai.sessions, at, report.ai.tasks);
      store("work-history.json", { ...history, source: alias });
      for (const s of report.ai.sessions) s.taskState = taskState(s);
      report.service = { ...service, samples: history.samples, completions: history.completions };
      if (alias) {
        report.ai.shortcutHint = "";
        report.ai.fleet = fleet;
        report.ai.remoteRoster = null;
        for (const row of [...report.ai.sessions, ...(report.ai.recent || [])]) delete row.window;
      }
      report = prepareSnapshot(report).sanitized;
      store("desk-cache.json", report);
    }
    store("collection-status.json", service);
    if (!report) report = last;
    if (report) Object.assign(report.service, service);
  } else if (report) Object.assign(report.service, prior);
  if (!report) return protocolError(alias ? "SSH source " + alias + " unavailable. Check SSH and remote installation." : "Local collection failed");
  if (report.service.failures) report.ai.events = [];
  const web = readJson(join(STATE_DIR, "web-status.json"));
  report.service.viewers = web?.ready && Date.now() - web.viewerAt < 60000 ? Number(web.viewers || 0) : 0;
  const prepared = prepareSnapshot(report);
  publishWeb(prepared);
  return framePreparedPayload(prepared.payload);
}

async function sharedMain() {
  const { withStateLock } = await import("./state-lock");
  if (process.argv.includes("--source")) {
    const choice = process.argv[process.argv.indexOf("--source") + 1];
    if (!choice) throw new Error("Expected SSH alias or local");
    const alias = choice === "local" ? "" : choice;
    const fleet = process.argv.includes("--fleet") ? process.argv[process.argv.indexOf("--fleet") + 1] : "";
    if (fleet && (!alias || fleet.length > 2048 || fleetHostsFromEnv({ INFOMARCHY_FLEET_HOSTS: fleet }).length !== fleet.split(",").length))
      throw new Error("Expected valid SSH aliases");
    const report = fetchReport(alias);
    withStateLock(STATE_DIR, "collection.lock", () => {
      if (!writePrivateStateFile(STATE_DIR, "source.json", JSON.stringify({ alias, fleet }))) throw new Error("Source write failed");
    });
    console.log(JSON.stringify({ source: alias || "local", host: report.host, sessions: report.ai.sessions.length }));
    return;
  }
  const config = sourceConfig();
  if (config.fleet) process.env.INFOMARCHY_FLEET_HOSTS = config.fleet;
  const fleet = config.alias && fleetEnabled() ? await fleetActivity() : [];
  await emit(withStateLock(STATE_DIR, "collection.lock", () => sharedReport(fleet)));
}

function publishWeb(prepared: ReturnType<typeof prepareSnapshot>) {
  const webCfg = parseJsonBounded(readRegularFileLimited(join(STATE_DIR, "web.json"), 8192) || "", 8192, 12);
  const webListening = !!(webCfg && typeof webCfg === "object" && (
    webCfg.listening === true
    || (webCfg.listening !== false && (typeof webCfg.token === "string" || (Array.isArray(webCfg.tokens) && webCfg.tokens.length)))
  ));
  if (webListening) {
    // Only the desktop receives peer IPs, even in the private web cache.
    const watched = prepared.sanitized.ai?.modelServers;
    for (const server of watched || []) if (server.peers) delete server.peers.addresses;
    const webPayload = watched ? JSON.stringify(prepared.sanitized) : prepared.payload;
    writePrivateStateFile(STATE_DIR, "web-snapshot.json", webPayload);
  }
}

async function runCollector() {
  if (process.argv.includes("--demo")) {
    await emit(frameSnapshot(demoSnapshot()));
    return;
  }
  // Asked by another machine's desk over SSH (see fleet-sessions.ts).
  // The optional metrics flag adds load, memory and model inventory. No
  // GitHub/Gitea or history walk. The caller wants presence and attention,
  // and a probe that costs a full tick on every remote host is one nobody can
  // afford to leave on. One line of JSON, bounded, no framing.
  if (process.argv.includes("--fleet-sessions")) {
    const sessions = await liveSessions(scanProcs(), { light: true });
    attachStaleness(sessions, Date.now(), { skipStale: true });
    const metrics = process.argv.includes("--metrics") ? {
      memory: Math.round(mem().pct || 0), load: cpu().load[0],
      models: ((await ollamaState()) as any)?.models?.map((model: any) => model.name) || [],
    } : undefined;
    await emit(fleetSessionsPayload(sessions, metrics) + "\n");
    return;
  }
  const phaseStart = performance.now();
  const probes: Record<string, { ms: number; failures: number }> = {};
  async function measure<T>(key: string, check: () => T | Promise<T>) {
    const start = performance.now();
    const value: any = await check();
    const failed = value?.ok === false || ["unavailable", "stale", "unauthenticated"].includes(value?.state)
      || (key === "fleet" && value.some((row: any) => !row.ok)) || (key === "ollama" && value?.present && !value.up);
    probes[key] = { ms: Math.round(performance.now() - start), failures: Number(prev.probes?.[key]?.failures || 0) + Number(!!failed) };
    return value as T;
  }
  const pids = scanProcs();
  const [cpuS, memS, diskS, netS, pingS, gpuS, sessions, ollama, externalIpS, github, gitea, containers, fleet, hermesUsage, hermesHosts, modelServers, binds] = await Promise.all([
    Promise.resolve(cpu()), Promise.resolve(mem()), disk(), net(), measure("network", ping), gpu(), measure("sessions", () => liveSessions(pids)),
    measure("ollama", ollamaState), externalIp(), measure("github", githubActivity), measure("gitea", giteaActivity),
    containerState(), measure("fleet", fleetActivity), hermesUsageActivity(), hermesHostsActivity(),
    modelServerState(process.env.INFOMARCHY_MODEL_SERVERS || ""),
    run(["hyprctl", "binds", "-j"], 600),
    grokBillingAllowed() ? refreshGrokBilling() : undefined,
    claudeRefreshAllowed() ? refreshClaudeAuthIfNeeded() : undefined,
  ]);
  const probesMs = Math.round(performance.now() - phaseStart);
  const claude = claudeHistory(), codex = codexHistory(), grok = grokHistory(), grokBot = grokBotHistory(), opencode = opencodeHistory(), pi = piHistory(), omp = piHistory(join(HOME, ".omp", "agent", "sessions"), "omp"), muse = museHistory(), hermes = hermesHistory(), kimi = kimiHistory(), cursor = cursorHistory();
  // Same priority as grok's own fallback below: a real cache (Omarchy's own
  // agents plugin) always wins over what we can read ourselves.
  const usage = agentsUsage();
  if (!usage.hermes && hermesUsage) usage.hermes = hermesUsage;
  recent.sort((a, b) => b.ts - a.ts);
  for (const entry of recent) entry.activityCell = activityCellIndex(entry.ts, heatDays);
  inferSessionIdsFromRecent(sessions, recent);
  attachSessionTopics(sessions, recent);
  attachHermesPromptTimes(sessions, hermesLastPromptTimes(sessions));
  attachGrokBotRoster(sessions, grokBot);
  const threads = process.argv.includes("--report") ? recentThreads(sessions, now) : [];
  attachStaleness(sessions);
  await refineSessionTopics(sessions, recent, ollama);
  const notificationState = deriveNotificationEvents(prev.sessionNotifications, sessions);
  const linkedRecent = linkRecentToLive(recent, sessions);
  const weekRecentCount = linkedRecent.filter(entry => entry.activityCell >= 0).length;
  // Default view still shows 40. Keep enough week rows in the snapshot for
  // heatmap drill-down without allowing an unbounded history payload.
  const dashboardRecent = linkedRecent.slice(0, Math.max(40, Math.min(1000, weekRecentCount)));
  const recentTruncated = linkedRecent.length > dashboardRecent.length;

  // Hyprland >= 0.56 takes Lua in `hyprctl dispatch`; older takes "dispatcher arg".
  let hyprLua = false;
  try { const v = parseJsonBounded(await run(["hyprctl", "version", "-j"], 800), 2048, 12) || {}; const m = String(v.tag || v.version || "").match(/(\d+)\.(\d+)/); hyprLua = !!m && (+m[1] > 0 || +m[2] >= 56); } catch {}

  const snapshot = {
    ts: now, hyprLua, host: (read("/etc/hostname") || "").trim() || null, user: process.env.USER || null,
    machine: {
      cpu: { pct: cpuS.pct, load: cpuS.load, cores: cpuS.cores }, mem: memS, disks: diskS, net: netS, ping: pingS,
      battery: battery(), gpu: gpuS, temp: temp(), uptime: uptime(), externalIp: externalIpS.address,
    },
    containers,
    ai: {
      sessions,
      projects: projectHealth(sessions),
      workspaces: workspaceGroups(sessions),
      attention: sessions.filter((s: any) => s.attention),
      events: notificationState.events,
      ...(process.argv.includes("--report") ? { tasks: [...recordedTasks(), ...threads], probes, probesMs, historyMs: Math.round(performance.now() - phaseStart) - probesMs } : {}),
      collisions: repoCollisions(sessions),
      counts, providers: { claude, codex, grok, grokBot, opencode, pi, omp, muse, hermes, kimi, cursor, ollama }, usage,
      usageDays: heatDays.map(localDayKey),
      heatmap: { start: start7, days: heatDays, cells: heat.map(c => [c.n, c.p]) },
      github, gitea,
      shortcutHint: shortcutHint(parseJsonBounded(binds, 50_000, 12)),
      ...(modelServers.length ? { modelServers } : {}),
      fleet,
      ...(hermesHosts ? { hermesHosts } : {}),
      remoteRoster: readRemoteRoster(),
      recent: dashboardRecent, recentTruncated,
    },
  };

  const prepared = prepareSnapshot(snapshot);
  if (!process.argv.includes("--report")) publishWeb(prepared);
  try {
    writePrivateStateFile(STATE_DIR, basename(PREV_FILE), JSON.stringify({
      ts: now,
      cpu: { ...cpuS._raw, pct: cpuS.pct },
      net: { dev: netS.dev, rx: netS.rx, tx: netS.tx, rxRate: netS.rxRate, txRate: netS.txRate },
      probes, agents: currentAgentRaw,
      externalIp: externalIpS,
      ciByRepo: currentCiByRepo,
      opencodeTotals: currentOpencodeTotals,
      grokUsageFiles: currentGrokUsageFiles,
      sessionNotifications: notificationState.tracked,
    }));
  } catch {}
  await emit(process.argv.includes("--report") ? prepared.payload : framePreparedPayload(prepared.payload));
}

// process.stdout.write() is asynchronous in Bun. Exiting right after it
// truncated pipes at exactly 128 KiB and wrote nothing at all to a file
// (measured 2026-09-04). Bun.write() resolves only once the bytes are handed
// to the fd, so it is the only safe way to combine output with process.exit.
async function emit(text: string): Promise<void> {
  await Bun.write(Bun.stdout, text);
}
if (import.meta.main) {
  // The desk is a background job: every poll, and every git/nvidia-smi/docker
  // child it spawns, yields to whatever the person is doing at the keyboard.
  // Children inherit the value, so one call covers the whole tree.
  try { setPriority(0, 10); } catch {}
  if (process.argv.includes("--refine-topics")) {
    try { await topicWorkerMain(); } catch {}
    process.exit(0);
  }
  if (process.argv.includes("--refresh-git")) {
    try { await gitWorkerMain(); } catch {}
    process.exit(0);
  }
  if (process.argv.includes("--doctor")) {
    const { alias, fleet } = sourceConfig();
    const state = readJson(join(STATE_DIR, "collection-status.json"));
    const cached = readJson(join(STATE_DIR, "desk-cache.json"));
    const current = state?.source === alias && cached?.service?.source === alias;
    const ageSeconds = current ? Math.round((Date.now() - state.success) / 1000) : null;
    const healthy = current && !state.failures && ageSeconds !== null && ageSeconds >= 0 && ageSeconds <= 45;
    console.log(JSON.stringify({ source: alias || "local", fleet, healthy, ageSeconds, bun: Bun.version,
      missing: ["flock", "timeout", ...(alias ? ["ssh"] : [])].filter(tool => !Bun.which(tool)),
      host: current ? cached.host : null, sessions: current ? cached.ai.sessions.length : 0, failures: state?.failures || 0,
      probes: current ? cached.ai.probes : {}, peers: current ? (cached.ai.fleet || []).map((r: any) =>
        ({ host: r.host, up: r.ok, sessions: r.sessions?.length, needsYou: r.needsYou, memory: r.metrics?.memory, load: r.metrics?.load, models: r.metrics?.models?.length })) : [] }));
    process.exit(healthy ? 0 : 1);
  }
  if (process.argv.includes("--shared") || process.argv.includes("--source")) {
    try { await sharedMain(); }
    catch {
      if (process.argv.includes("--source")) { console.error("Source check failed. Verify SSH, Bun and the plugin checkout."); process.exit(1); }
      await emit(protocolError("Shared collection failed. Check source configuration and state directory."));
    }
    process.exit(0);
  }
  try { await runCollector(); }
  catch { try { await emit(protocolError("collector failed safely")); } catch {} }
  // Orphaned grandchildren of killed tools can hold our pipes open; a pending
  // read on one keeps Bun alive indefinitely. The frame is written — leave.
  process.exit(0);
}
