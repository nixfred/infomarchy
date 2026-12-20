import { sessionTitleTopic, projectNameSegment } from "./collector.ts";
import { redactCredentials, redactCredentialsFull, modelServerConfig, modelServerState, modelPeers, shortcutHint } from "./collector.ts";

import { turnMarker, recordedTasks, reportHistory, taskState, pollDelay, sourceCommand } from "./collector";

describe("shared dashboard", () => {
  test("SSH failure retains only same-source data, suppresses events and backs off", () => {
    const home = mkdtempSync(join(testRoot, "unavailable-"));
    const dir = join(home, "infomarchy");
    mkdirSync(dir, {mode:0o700});
    symlinkSync("/usr/bin/false", join(home, "ssh"));
    const invoke = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "collector.ts"), "--shared"], {
      env: { HOME: home, PATH: home, XDG_STATE_HOME: home, INFOMARCHY_SKIP_FLEET:"1" }
    }).stdout.toString();
    const save = (key: string, data: any) => writeFileSync(join(dir,key+".json"), JSON.stringify(data), {mode:0o600});
    save("source", {alias:"dev"});
    save("desk-cache", {host:"dev",ai:{sessions:[],events:[{reason:"old"}]},service:{source:"dev",success:Date.now()}});
    save("collection-status", {source:"dev",next:0,success:Date.now()});
    expect(decodeFrames(invoke())).toMatchObject({host:"dev",service:{failures:1},ai:{events:[]}});
    expect(decodeFrames(invoke()).service.failures).toBe(1);
    save("source", {alias:"other"});
    expect(JSON.parse(invoke())).toMatchObject({type:"error"});
  });

  test("desktop and terminal views of one turn count once", () => {
    const stamp = Date.now();
    const turn = { provider:"codex", project:"demo", session:"a", turnState:"done", turnAt:stamp };
    const task = { ...turn, state:"done", at:stamp };
    const duplicate = reportHistory(null,[turn],stamp,[task]);
    const gap = reportHistory(duplicate,[],stamp+1000);
    expect(reportHistory(gap,[turn],stamp+2000,[task]).completions).toHaveLength(1);
    expect(duplicate.completions).toHaveLength(1);
    expect(reportHistory(duplicate,[],stamp,[task]).completions).toHaveLength(1);
  });

  test("append-only records resume at complete lines and reset after rotation", () => {
    const home = mkdtempSync(join(testRoot,"append-"));
    const path = join(home,"log");
    const rows = () => JSON.parse(Bun.spawnSync([process.execPath, "-e",
      'import {historyRows} from "./collector";console.log(JSON.stringify(historyRows(process.env.LOG,"codex")))', "--", "--report"],
      {cwd:import.meta.dir, env:{HOME:home, XDG_STATE_HOME:home, LOG:path}}).stdout.toString());
    writeFileSync(path,'{"ts":1,"text":"a"}\n{"ts":2,');
    expect(rows().map((r:any)=>r.text)).toEqual(["a"]);
    expect(existsSync(join(home,"infomarchy","codex-rows.json"))).toBe(true);
    appendFileSync(path,'"text":"b"}\n');
    expect(rows().map((r:any)=>r.text)).toEqual(["a","b"]);
    renameSync(path,path+".1");
    writeFileSync(path,'{"ts":3,"text":"c"}\n');
    expect(rows().map((r:any)=>r.text)).toEqual(["c"]);
  });
  test("SSH accepts aliases only and never authorizes remote billing calls", () => {
    for (const alias of ["-oProxyCommand", "a b", "evil;echo", "x\n", "host@abc"]) expect(() => sourceCommand(alias, false, true)).toThrow();
    const argv = sourceCommand("dev-host", true, true);
    expect(argv).toContain("-oStrictHostKeyChecking=yes");
    expect(argv.slice(-2)[0]).toBe("dev-host");
    expect(argv.at(-1)).toContain("--force-refresh");
    expect(argv.at(-1)).not.toContain("--usage-visible");
    expect(sourceCommand("", false, true)).toContain("--usage-visible");
  });

  test("headless turn detection separates active, completed, aborted and old events", () => {
    const stamp = Date.now();
    const event = (type: string) => JSON.stringify({ type:"event_msg",timestamp:new Date(stamp).toISOString(),payload:{type} });
    expect(turnMarker(event("item_completed"),stamp)?.state).toBe("active");
    expect(turnMarker(event("task_started"),stamp+180000)?.state).toBe("recent");
    expect(turnMarker(event("token_count")+"\n"+event("task_complete"),stamp)?.state).toBe("done");
    expect(turnMarker(event("turn_aborted"),stamp)?.state).toBe("stopped");
    expect(turnMarker('{"type":"response_item","payload":{"type":"task_complete"}}',stamp)).toBeNull();
  });

  test("idle reports and consecutive failures back off with a firm ceiling", () => {
    expect(pollDelay(0, false)).toBeGreaterThan(pollDelay(0, true));
    expect(pollDelay(1, true)).toBeLessThan(pollDelay(3, true));
    expect(pollDelay(250, false)).toBe(60000);
  });

  test("completion history is deduplicated and never infers completion from disappearance", () => {
    const done = { provider: "codex", session: "s1", project: "project", attention: "done", topic: "private" };
    const stamp = Date.now();
    let h = reportHistory(null, [done, {attention:"waiting"}], stamp);
    h = reportHistory(h, [done], stamp);
    expect(h.completions).toHaveLength(1);
    expect(h.samples[0]).toMatchObject({ peak:2, requests:1, completed:1 });
    expect(JSON.stringify(h)).not.toContain("private");
    expect(reportHistory(h, [], stamp + 8 * 86400000).completions).toHaveLength(0);
    expect(taskState({ stale: true, attention: "blocked" })).toBe("blocked");
    expect(taskState({ stale: true })).toBe("stalled");
  });

  test("task board reads explicit Codex goals and Claude task status", () => {
    const dir = mkdtempSync(join(testRoot, "tasks-"));
    const path = join(dir, "goals.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE thread_goals(thread_id,objective,status,updated_at_ms); INSERT INTO thread_goals VALUES('thread123','ship','complete',1)");
    db.close();
    mkdirSync(join(dir, "thread456"));
    writeFileSync(join(dir,"thread456","1.json"), JSON.stringify({subject:"build",status:"in_progress"}));
    expect(recordedTasks(path,dir).map(t => [t.title,t.state])).toEqual([["build","in_progress"],["ship","done"]]);
  });
});

describe("desk discovery", () => {
  test("missing shortcuts are distinct from unavailable Hyprland data", () => {
    const hide = { arg: "omarchy-shell infomarchy toggleDashboard" };
    const show = { arg: "omarchy-shell shell toggle nixfred.infomarchy '{}'" };
    expect(shortcutHint(null)).toBe("");
    expect(shortcutHint([])).toContain("Configure keyboard shortcuts");
    expect(shortcutHint([{ arg: "omarchy-shell infomarchy togglePrivacy" }])).toContain("No desk");
    expect(shortcutHint([hide])).toContain("No overlay");
    expect(shortcutHint([show])).toContain("No dashboard");
    expect(shortcutHint([hide, show])).toBe("");
    expect(shortcutHint([{ description: "Infomarchy: AI info desk" }, hide])).toBe("");
  });

  test("only four explicitly named unique local ports are watched", async () => {
    expect(await modelServerState("")).toEqual([]);
    expect([...modelServerConfig("bad:0,host:65536,http://remote:80,a:42,dup:42,b:8,c:1,d:65535,e:7")])
      .toEqual([[42, "a"], [8, "b"], [1, "c"], [65535, "d"]]);
  });

  test("socket counts distinguish clients, connections, loopback and missing ss", () => {
    expect(modelPeers(null)).toBeNull();
    expect(modelPeers("garbage")).toBeNull();
    expect(modelPeers("")).toEqual({ count: 0, connections: 0, addresses: [] });
    const peers = ["127.0.0.1", "[::1]", "[::ffff:192.0.2.1]", "192.0.2.1", "[2001:db8::1]"];
    expect(modelPeers(peers.map(ip => "0 0 *:8731 " + ip + ":2345").join("\n")))
      .toEqual({ count: 2, connections: 3, addresses: ["192.0.2.1", "2001:db8::1"] });
  });

  test("model watcher handles both API prefixes, Ollama, malformed replies and redirects", async () => {
    const paths: string[] = [];
    let mode = "standard";
    const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(req.method + " " + path);
      if (mode === "redirect") return Response.redirect(new URL("/unexpected", req.url));
      if (mode === "bad") return Response.json({ data: "oops" });
      if (mode === "large") return Response.json({ data: [], extra: "x".repeat(256 * 1024) });
      if (path === "/api/ps") return Response.json({ models: [{ name: "resident" }] });
      if (mode === "prefix" && path === "/v1/models") return new Response("", { status: 404 });
      return Response.json({ data: [{ id: "test-model" }, null, { id: {} }] });
    } });
    const read = async (label = "llama.cpp") => (await modelServerState(label + ":" + fixture.port))[0];
    try {
      expect(await read()).toMatchObject({ up: true, models: ["test-model"] });
      mode = "prefix";
      expect((await read("lemonade")).models).toEqual(["test-model"]);
      expect((await read("ollama")).models).toEqual(["resident"]);
      expect(paths).toEqual(["GET /v1/models", "GET /v1/models", "GET /api/v1/models", "GET /api/ps"]);
      mode = "bad";
      expect((await read()).up).toBe(false);
      mode = "redirect";
      expect((await read()).up).toBe(false);
      expect(paths).not.toContain("GET /unexpected");
      mode = "large";
      expect((await read()).up).toBe(false);
    } finally { fixture.stop(true); }
  });

  test("a stalled inventory cannot hold the desk open", async () => {
    const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const start = performance.now();
      const [row] = await modelServerState("stalled:" + fixture.port);
      expect(row.up).toBe(false);
      expect(performance.now() - start).toBeLessThan(2500);
    } finally { fixture.stop(true); }
  });
});
import { repoRootFromFs, commitCacheEntry } from "./collector.ts";
import { statusHeadOid, parseGitStatus } from "./ai-ops.ts";
import { parseTopicCache, planTopicJobs, parseTopicJobs, topicWorkerAlive, runTopicJobs } from "./collector.ts";
import { parseGrokCreditsConfig, grokBillingFromUnifiedLog, grokObservedLimits, grokBillingRefreshDue, GROK_BILLING_REFRESH_MS, GROK_BILLING_FORCE_FLOOR_MS, forceRefreshRequested, grokBillingAllowed, claudeRefreshAllowed, usageCardVisible, claudeRefreshDue, withGrokObservedLimits, refreshGrokBilling, claudeOauthExpiredAt } from "./collector.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "os";
import { join, relative } from "path";
import { providerOf, agentProviderOf, applyBackgroundHosts, childPids, processTreeSample, cleanProviderSessionId, claimWorkerLock, cpuPctFromCounters, readBattery, sqliteFileIdentity, prepareSnapshot, titleLooksBusy, cmdIsTurnInhibitor, sessionIdFrom, sessionHostsFromEnvironment, tmuxSocketFromEnvironment, parseTmuxPanes, parseTmuxClients, tmuxPaneForAncestors, linkRecentToLive, inferSessionIdsFromRecent, attachSessionTopics, localSessionSummary, cleanGeneratedSummary, activityCellIndex, parseExternalIpTrace, externalIpCacheFresh, frameSnapshot, parseJsonBounded, readRegularFileLimited, safePrompt, sessionPresentation, writePrivateStateFile, decodeProjectDir, dropPartialFirstLine, readHistoryTail, readRegularFileHead, rolloutSessionId, rolloutCwd, topicCacheHit, topicRetryBlocked, pruneTopicCache, reapStateTempFiles, parseGpuLine, parseDfRows, plausibleTimestamp, normalizeUsage, normalizeUsageLimit, ollamaHostIsLocal, topicRefinementAllowed, terminate, rateForModel, estimateValue, valueSummary, alignDailyTokens, localDayKey, loadPricing, todayValueEstimate, herdrSocketFromEnvironment, herdrClientPids, herdrWindowFor, boomuxClientShellId, boomuxWindowFor, backgroundDaemonKind, parseClaudeAgents, sessionStaleness, attachStaleness, opencodeUsageFromRows, STALE_AFTER_MS, decodeBase32, grokBotLine, grokBotRow, grokBotAttention, attachGrokBotRoster, grokSessionUsage, usageModelBreakdown, windowMatchesProvider, hermesSessionByPid, validNetDevice, observationalGitCommand, observationalGitEnv, piUserText, piSessionIdFromName, grokTurnFromUpdate, foldGrokTurnsChunk, emptyGrokFileEntry, newestGrokFiles, grokEntryFromPrev, grokUsageFilesForPrev, cursorProjectPath, cursorUserText, cursorTimestamp, cursorTranscriptBusy, cursorIsWorker, cursorWorkspaceDir, cursorCurrentChat, sessionBusyState, hermesBootstrapArgs, hermesLeaseProvider, hermesSessionId, hermesTurnPids, hermesOpenGatewayChats, hermesIsGateway, HERMES_CHAT_WINDOW_MS, attachHermesPromptTimes, museUserPrompt, museWorkspaceRoot, museUsageRow, museUsageFromRows } from "./collector.ts";
import { sessionEventId } from "./notification-events.ts";

const OFFLINE_PRELOAD = join(import.meta.dir, "tests", "collector-offline.ts");

const testRoot = mkdtempSync(join(tmpdir(), "infomarchy-test-"));
const historyFixture = join(testRoot, "history");
const fixture = join(testRoot, "races");
afterAll(() => rmSync(testRoot, { recursive: true, force: true }));

test("collector fixtures stay outside the live plugin tree", () => {
  const relativeFixture = relative(import.meta.dir, fixture);
  expect(relativeFixture === ".." || relativeFixture.startsWith("../")).toBe(true);
});

// Grok Bot names each persistence file with the RFC 4648 base32 of its slice
// key. Encoding here also cross-checks the collector's decoder.
function encodeBase32(value: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, accumulator = 0, out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += alphabet[(accumulator >> bits) & 31]; }
  }
  if (bits) out += alphabet[(accumulator << (5 - bits)) & 31];
  return out.toLowerCase();
}

function decodeFrames(output: string): any {
  const frames = output.trim().split("\n").map(line => JSON.parse(line));
  const payload = frames.filter(frame => frame.type === "chunk").map(frame => frame.data).join("");
  expect(frames.at(-1)).toMatchObject({ v: 1, type: "end", chars: payload.length });
  return JSON.parse(payload);
}

describe("opencodeUsageFromRows", () => {
  const day = 86400_000;
  const at = (stamp: number, over: any = {}) => ({
    provider: "kimi-code-plan-global", model: "k3", ts: stamp, session: "s1",
    input: 100, output: 10, reasoning: 0, cacheRead: 5000, cacheWrite: 20, ...over,
  });

  test("groups by provider and model, so two providers serving one model stay apart", () => {
    // OpenCode runs several providers at once; merging on model alone would
    // put a subscription plan and a metered endpoint in the same row.
    const stamp = Date.now();
    const u = opencodeUsageFromRows([
      at(stamp),
      at(stamp, { provider: "opencode-go", model: "k3" }),
    ], stamp);
    expect(Object.keys(u.modelUsage).sort()).toEqual(["kimi-code-plan-global/k3", "opencode-go/k3"]);
  });

  test("cache reads are recorded but never counted as burn", () => {
    // The cheap path would swamp the scale — the same rule the rest of the
    // desk follows. 100 in + 10 out + 20 cache write = 130, not 5130.
    const stamp = Date.now();
    const u = opencodeUsageFromRows([at(stamp)], stamp);
    expect(u.todayTotalTokens).toBe(130);
    expect(u.todayTokensByModel["kimi-code-plan-global/k3"]).toBe(130);
    expect(u.modelUsage["kimi-code-plan-global/k3"].cacheReadInputTokens).toBe(5000);
  });

  test("today is today, and older turns still count toward lifetime", () => {
    const stamp = Date.now();
    const u = opencodeUsageFromRows([at(stamp), at(stamp - 3 * day, { session: "s2" })], stamp);
    expect(u.todayPrompts).toBe(1);
    expect(u.totalPrompts).toBe(2);
    expect(u.todaySessions).toBe(1);
    expect(u.totalSessions).toBe(2);
    expect(u.modelUsage["kimi-code-plan-global/k3"].inputTokens).toBe(200);
  });

  test("reasoning tokens are output, because that is what they are billed as", () => {
    const stamp = Date.now();
    const u = opencodeUsageFromRows([at(stamp, { reasoning: 40 })], stamp);
    expect(u.modelUsage["kimi-code-plan-global/k3"].outputTokens).toBe(50);
    expect(u.todayTotalTokens).toBe(170);
  });

  test("nothing to report reads as nothing, never as a provider that burned zero", () => {
    // An empty result must not render a tab claiming 0 tokens used.
    expect(opencodeUsageFromRows([])).toBeNull();
    expect(opencodeUsageFromRows([{ provider: "", model: "", ts: 0 }] as any)).toBeNull();
  });

  test("a row missing its model or timestamp is skipped, not guessed", () => {
    const stamp = Date.now();
    const u = opencodeUsageFromRows([at(stamp), { provider: "x", model: "", ts: stamp }, at(stamp, { ts: 0 })], stamp);
    expect(u.totalPrompts).toBe(1);
  });

  test("recentDays carries the date shape the trend chart reads", () => {
    const stamp = Date.now();
    const u = opencodeUsageFromRows([at(stamp)], stamp);
    expect(alignDailyTokens(u.recentDays, [localDayKey(stamp)])).toEqual([130]);
  });
});

describe("sessionStaleness", () => {
  const hours = (n: number) => Date.now() - n * 3600_000;

  test("a herdr pane is reachable, so its session is never called stale", () => {
    // Reported from a live desk: 14 cards, 12 wearing STALE, including
    // sessions running right then. Every agent on that machine runs inside
    // herdr, and herdr was absent from the reachable list, so the whole
    // session list aged into STALE at 6 hours.
    const herdr = { kind: "herdr", workspaceId: "w2", tabId: "w2:t3", paneId: "w2:p7" };
    const old = sessionStaleness({ hosts: [herdr], topicAt: hours(45) });
    expect(old.unattended).toBe(false);
    expect(old.stale).toBe(false);
  });

  test("any one of workspace, tab or pane id is enough, matching what the click uses", () => {
    // focusHerdrPane jumps with any single id, so reachability must agree.
    for (const host of [{ kind: "herdr", workspaceId: "w1" }, { kind: "herdr", tabId: "w1:t1" }, { kind: "herdr", paneId: "w1:p1" }])
      expect(sessionStaleness({ hosts: [host], topicAt: hours(45) }).stale).toBe(false);
  });

  test("a herdr host carrying no ids is still unreachable", () => {
    // Nothing to jump to means nothing a human can get back to.
    expect(sessionStaleness({ hosts: [{ kind: "herdr" }], topicAt: hours(45) }).stale).toBe(true);
  });

  test("a background session counts as unattended even when it can be attached to", () => {
    // Deliberate and unchanged: nobody is sitting at a daemon-hosted session,
    // so it ages into STALE whether or not `claude attach` could reach it.
    // Herdr is the opposite case — a pane is a place a human actually sits.
    expect(sessionStaleness({ hosts: [{ kind: "background" }], topicAt: hours(7) }).stale).toBe(true);
    expect(sessionStaleness({ hosts: [{ kind: "background", attachId: "abc" }], topicAt: hours(7) }).stale).toBe(true);
  });

  test("busy or recent sessions are never stale", () => {
    expect(sessionStaleness({ hosts: [], busy: true, topicAt: hours(45) }).stale).toBe(false);
    expect(sessionStaleness({ hosts: [], topicAt: hours(1) }).stale).toBe(false);
  });
});

describe("providerOf", () => {
  const hermesBoot = "import os, re, sys\nsys.path.insert(0, '/h/.hermes/hermes-agent')\nfrom hermes_cli.main import main\nsys.exit(main())";
  const py = "/h/.hermes/tools/python-3.14/bin/python3";
  test("treats the installer's `python3 -I -c <bootstrap>` Hermes shim as a session", () => {
    expect(providerOf([py, "-I", "-c", hermesBoot])).toBe("hermes");
    expect(providerOf([py, "-I", "-c", hermesBoot, "--yolo"])).toBe("hermes");
    expect(hermesBootstrapArgs([py, "-I", "-c", hermesBoot, "chat"])).toEqual(["chat"]);
  });

  test("ignores Hermes bootstrap services (gateway, serve)", () => {
    expect(providerOf([py, "-I", "-c", hermesBoot, "gateway", "run"])).toBeNull();
    expect(providerOf([py, "-I", "-c", hermesBoot, "serve", "--isolated"])).toBeNull();
    expect(providerOf([py, "-c", "print('hermes')"])).toBeNull();
  });

  test("a Hermes process holding a live lease is a session even as `serve`", () => {
    const leases = new Map([[42, "20261007_112455_b2f63f"]]);
    expect(hermesLeaseProvider([py, "-I", "-c", hermesBoot, "serve"], 42, leases)).toBe("hermes");
    expect(hermesLeaseProvider([py, "-I", "-c", hermesBoot, "serve"], 43, leases)).toBeNull();
    // A reused pid running something else must not inherit the stale lease.
    expect(hermesLeaseProvider(["/usr/bin/vim", "notes"], 42, leases)).toBeNull();
  });

  test("the Hermes gateway is a session only while it holds a chat's lease", () => {
    const leases = hermesSessionByPid({
      entries: [{ pid: 704, session_id: "agent:main:local:dm:local-abcdef12", surface: "gateway:local" }],
    });
    expect(providerOf([py, "-I", "-c", hermesBoot, "gateway", "run"])).toBeNull();
    expect(hermesLeaseProvider([py, "-I", "-c", hermesBoot, "gateway", "run"], 704, leases)).toBe("hermes");
    expect(hermesLeaseProvider([py, "-I", "-c", hermesBoot, "gateway", "run"], 704, new Map())).toBeNull();
  });

  test("only the Hermes gateway subcommand is the gateway", () => {
    expect(hermesIsGateway([py, "-I", "-c", hermesBoot, "gateway", "run"])).toBe(true);
    expect(hermesIsGateway([py, "-I", "-c", hermesBoot, "serve"])).toBe(false);
    expect(hermesIsGateway([py, "-I", "-c", hermesBoot])).toBe(false);
    expect(hermesIsGateway(["/usr/bin/gateway"])).toBe(false);
  });

  test("treats an interactive Codex CLI as a session", () => {
    expect(providerOf(["/usr/bin/codex", "--yolo"])).toBe("codex");
  });

  test("ignores Codex app-server and mcp-server daemons", () => {
    expect(providerOf(["/usr/lib/chatgpt/resources/codex", "-c", "features.code_mode_host=true", "app-server"])).toBeNull();
    expect(providerOf(["codex", "mcp-server"])).toBeNull();
  });

  test("keeps the Grok Bot browser process and drops its Electron helpers", () => {
    // Electron rewrites the process title, so /proc/<pid>/cmdline arrives as a
    // single unsplit argv[0] — and the install path itself contains a space.
    expect(providerOf(["/opt/Grok Bot/grok-bot --ozone-platform=wayland --enable-wayland-ime"])).toBe("grok-bot");
    expect(providerOf(["/opt/Grok Bot/grok-bot --type=renderer --no-sandbox"])).toBeNull();
    expect(providerOf(["/opt/Grok Bot/grok-bot --type=zygote --no-zygote-sandbox"])).toBeNull();
    expect(providerOf(["/opt/Grok Bot/grok-bot", "/opt/Grok Bot/resources/app.asar/dist/local-exec-daemon/main.cjs"])).toBeNull();
    expect(providerOf(["/opt/Grok Bot/chrome_crashpad_handler", "--monitor-self-annotation=ptype=crashpad-handler"])).toBeNull();
  });

  test("does not confuse the Grok CLI with the Grok Bot desktop app", () => {
    expect(providerOf(["node", "/home/u/.local/share/mise/installs/npm-xai-official-grok/latest/bin/grok"])).toBe("grok");
    expect(providerOf(["cat", "/opt/Grok Bot/grok-bot"])).toBeNull();
  });

  test("ignores the Ollama daemon but keeps chats", () => {
    expect(providerOf(["ollama", "serve"])).toBeNull();
    expect(providerOf(["/usr/bin/ollama", "run", "llama3"])).toBe("ollama");
  });

  test("ignores OpenCode services but keeps its TUI and run sessions", () => {
    expect(providerOf(["opencode", "serve"])).toBeNull();
    expect(providerOf(["/usr/bin/opencode"])).toBe("opencode");
    expect(providerOf(["opencode", "run", "inspect this"])).toBe("opencode");
  });

  test("matches the .exe binary name mise installs OpenCode under", () => {
    const exe = "/home/u/.local/share/mise/installs/opencode/latest/node_modules/@opencode/cli/bin/opencode.exe";
    expect(providerOf([exe, "--auto"])).toBe("opencode");
    expect(providerOf([exe, "serve", "--service"])).toBeNull();
  });

  test("recognizes Hermes as an interactive agent provider", () => {
    expect(providerOf(["/home/user/.hermes/bin/hermes"])).toBe("hermes");
  });

  test("recognizes Hermes launched via the -m hermes_cli.main module form", () => {
    // A bare module form or one with an interactive flag is a live session
    // (this is how optional shebang-less installs actually launch). It was
    // invisible before the hermes_cli.main pattern was added.
    expect(providerOf(["/home/j_kro/.hermes/hermes-agent/venv/bin/python", "-m", "hermes_cli.main", "--yolo"])).toBe("hermes");
    expect(providerOf(["/home/j_kro/.hermes/hermes-agent/venv/bin/python", "-m", "hermes_cli.main", "chat"])).toBe("hermes");
  });

  test("keeps Hermes daemons and service subcommands off the desk", () => {
    expect(providerOf(["/home/j_kro/.hermes/hermes-agent/venv/bin/python", "-m", "hermes_cli.main", "gateway", "run"])).toBeNull();
    expect(providerOf(["/home/j_kro/.hermes/hermes-agent/venv/bin/python", "-m", "hermes_cli.main", "proxy", "start", "--provider", "nous"])).toBeNull();
    expect(providerOf(["python", "-m", "hermes_cli.main", "cron", "list"])).toBeNull();
  });

  test("recognizes Muse however mise resolved it", () => {
    // Muse installs as a shell launcher on PATH that execs the real CLI out of
    // a mise install directory, so the process can present either path.
    expect(providerOf(["muse"])).toBe("muse");
    expect(providerOf(["/home/user/.local/bin/muse"])).toBe("muse");
    expect(providerOf(["/home/user/.local/share/mise/installs/http-muse/latest/muse"])).toBe("muse");
    // "muse" is a short, ordinary word: reading or editing a file named for it
    // must not put a card on the desk.
    expect(providerOf(["cat", "/usr/bin/muse"])).toBeNull();
    expect(providerOf(["vim", "notes/muse"])).toBeNull();
    expect(providerOf(["amuse"])).toBeNull();
  });

  test("recognizes Antigravity and agy, ignoring background services", () => {
    expect(providerOf(["/usr/bin/antigravity"])).toBe("antigravity");
    expect(providerOf(["agy"])).toBe("antigravity");
    expect(providerOf(["agy", "remote-control", "start"])).toBeNull();
    expect(providerOf(["agy", "mic-serve"])).toBeNull();
  });

  test("recognizes the Pi coding agent and ignores a path that merely contains pi", () => {
    expect(providerOf(["pi"])).toBe("pi");
    expect(providerOf(["/home/u/.local/share/mise/installs/pi/0.85.1/pi/pi"])).toBe("pi");
    expect(providerOf(["cat", "/usr/bin/pi"])).toBeNull();
    expect(providerOf(["omp"])).toBe("omp");
    expect(providerOf(["/home/u/.local/share/mise/installs/github-can1357-oh-my-pi/18.18.3/omp", "__omp_worker_text_predict"])).toBe("omp");
    expect(providerOf(["cat", "/usr/bin/omp"])).toBeNull();
    expect(providerOf(["/usr/bin/romp"])).toBeNull();
    expect(providerOf(["vim", "notes/pi"])).toBeNull();
  });
});

describe("multiplexer session identity", () => {
  test("extracts only documented Herdr, Boomux, and tmux identity fields", () => {
    const hosts = sessionHostsFromEnvironment([
      "TOKEN=must-never-appear", "HERDR_ENV=1", "HERDR_WORKSPACE_ID=w1", "HERDR_TAB_ID=w1:t2", "HERDR_PANE_ID=w1:p3",
      "BOOMUX_WORKSPACE_ID=workspace-123", "BOOMUX_WORKSPACE=atlas", "BOOMUX_SHELL_ID=shell-456", "BOOMUX_SHELL_NAME=builder", "BOOMUX_RUN_ID=run-789",
      "TMUX=/tmp/tmux/default,1,0", "TMUX_PANE=%7",
    ].join("\0") + "\0");
    expect(hosts.map(host => host.kind)).toEqual(["herdr", "boomux", "tmux"]);
    expect(hosts[0]).toMatchObject({ workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p3" });
    expect(hosts[1]).toMatchObject({ workspace: "atlas", shell: "builder", shellId: "shell-456", runId: "run-789" });
    expect(hosts[2]).toMatchObject({ paneId: "%7" });
    expect(tmuxSocketFromEnvironment("TMUX=/tmp/tmux-1000/custom,1,0\0TOKEN=hidden\0")).toBe("/tmp/tmux-1000/custom");
    expect(tmuxSocketFromEnvironment("TMUX=../../bad,1,0\0")).toBe("");
    expect(JSON.stringify(hosts)).not.toContain("must-never-appear");
  });

  test("parses bounded tmux inventory and resolves the nearest pane", () => {
    const panes = parseTmuxPanes("320\t%7\twork\t2\t1\t/home/user/project\t1\ninvalid\n");
    expect(panes).toEqual([{ pid: 320, paneId: "%7", session: "work", window: "2", pane: "1", cwd: "/home/user/project", active: true, server: "" }]);
    expect(parseTmuxClients("410\twork\n")).toEqual([{ pid: 410, session: "work", server: "", paneId: "" }]);
    // Clients report their current pane so two terminals on one session resolve separately.
    expect(parseTmuxClients("410\twork\t%7\n411\twork\t%9\n")).toEqual([
      { pid: 410, session: "work", server: "", paneId: "%7" },
      { pid: 411, session: "work", server: "", paneId: "%9" },
    ]);
    expect(tmuxPaneForAncestors([900, 500, 320, 1], panes)?.paneId).toBe("%7");
    expect(tmuxPaneForAncestors([900], panes, "%7")?.session).toBe("work");
    expect(tmuxPaneForAncestors([900], panes, "%8")).toBeNull();
  });
});

describe("external IP cache", () => {
  test("accepts only IP-shaped Cloudflare trace values", () => {
    expect(parseExternalIpTrace("fl=1\nip=203.0.113.8\n")).toBe("203.0.113.8");
    expect(parseExternalIpTrace("ip=2001:db8::1\n")).toBe("2001:db8::1");
    expect(parseExternalIpTrace("ip=$(touch /tmp/nope)\n")).toBeNull();
    expect(parseExternalIpTrace("ip=1.2.3.999\n")).toBeNull();
    expect(parseExternalIpTrace("ip=:::1\n")).toBeNull();
    expect(parseExternalIpTrace("fl=1\n")).toBeNull();
  });

  test("backs off for 15 minutes after success or failure", () => {
    const stamp = 2_000_000;
    expect(externalIpCacheFresh({ address: null, checkedAt: stamp - 1 }, stamp)).toBe(true);
    expect(externalIpCacheFresh({ address: "203.0.113.8", checkedAt: stamp - 899_999 }, stamp)).toBe(true);
    expect(externalIpCacheFresh({ address: null, checkedAt: stamp - 900_000 }, stamp)).toBe(false);
    expect(externalIpCacheFresh({ address: null, checkedAt: stamp + 1 }, stamp)).toBe(false);
  });
});

describe("busy detection", () => {
  test("titleLooksBusy matches processing titles and not idle checkmarks", () => {
    expect(titleLooksBusy("🧠 Processing request.")).toBe(true);
    expect(titleLooksBusy("⚙️ Processing request.")).toBe(true);
    expect(titleLooksBusy("✅ All five PRs checked")).toBe(false);
    expect(titleLooksBusy("wallpaper.Larry")).toBe(false);
  });

  test("cmdIsTurnInhibitor matches Grok's idle-inhibit, not other inhibitors", () => {
    expect(cmdIsTurnInhibitor(["systemd-inhibit", "--what=idle", "--who=grok", "--why=agent turn in progress", "sleep", "infinity"])).toBe(true);
    expect(cmdIsTurnInhibitor(["/usr/bin/systemd-inhibit", "--what=idle", "--who=grok", "--why=agent turn in progress", "sleep", "infinity"])).toBe(true);
    expect(cmdIsTurnInhibitor(["systemd-inhibit", "--what=sleep", "--who=Omarchy", "--why=Lock screen before suspend"])).toBe(false);
    expect(cmdIsTurnInhibitor(["grok", "--yolo"])).toBe(false);
  });
});

describe("activity heatmap filtering metadata", () => {
  const days = Array.from({ length: 7 }, (_, i) => new Date(2026, 7, 21 + i, 0, 0, 0, 0).getTime());

  test("maps a local timestamp to the same day/hour cell as the heatmap", () => {
    expect(activityCellIndex(new Date(2026, 7, 24, 14, 32).getTime(), days)).toBe(3 * 24 + 14);
  });

  test("rejects stale, malformed, and unavailable activity ranges", () => {
    expect(activityCellIndex(new Date(2026, 7, 20, 23, 59).getTime(), days)).toBe(-1);
    expect(activityCellIndex("not-a-time", days)).toBe(-1);
    expect(activityCellIndex(Date.now(), [])).toBe(-1);
  });
});

describe("recent prompt live-window linking", () => {
  test("extracts provider session IDs without exposing unrelated environment values", () => {
    expect(sessionIdFrom("codex", ["codex"], "TOKEN=do-not-read\0CODEX_THREAD_ID=01a04631-65f2-7140-a12c-ff1ecbc5d0a4\0"))
      .toBe("01a04631-65f2-7140-a12c-ff1ecbc5d0a4");
    expect(sessionIdFrom("claude", ["claude", "--resume", "e28daec7-27df-4c04-a1a4-9898b1a4d60b"], ""))
      .toBe("e28daec7-27df-4c04-a1a4-9898b1a4d60b");
    expect(sessionIdFrom("opencode", ["opencode", "-s", "ses_12345678"], "")).toBe("ses_12345678");
    expect(sessionIdFrom("pi", ["pi", "--session", "01a079f4-d5cd-7401-b539-8d9e6d780c9f"], "")).toBe("01a079f4-d5cd-7401-b539-8d9e6d780c9f");
    expect(sessionIdFrom("codex", ["codex", "--session-id", "../bad"], "TOKEN=secret\0")).toBe("");
  });

  test("marks only an exact provider and session match as live and clickable", () => {
    const recent = [
      { provider: "codex", session: "session-open", text: "open" },
      { provider: "codex", session: "session-closed", text: "closed" },
      { provider: "claude", session: "session-open", text: "other provider" },
    ];
    const sessions = [{
      provider: "codex", sessionIds: ["session-helper", "session-open"],
      window: { address: "0xabc", workspace: 4, title: "must not leak into recent" },
    }];
    expect(linkRecentToLive(recent, sessions)).toEqual([
      { ...recent[0], live: true, window: { address: "0xabc", workspace: 4 } },
      { ...recent[1], live: false, window: null },
      { ...recent[2], live: false, window: null },
    ]);
  });

  test("infers one newly started agent from exact provider, directory, and time", () => {
    const sessions = [{ provider: "claude", cwd: "~/Work", startedAt: 1000, session: "", sessionIds: [] }];
    const recent = [
      { provider: "claude", project: "~/Other", ts: 3000, session: "wrong-project" },
      { provider: "claude", project: "~/Work", ts: 2000, session: "session-right" },
    ];
    inferSessionIdsFromRecent(sessions, recent);
    expect(sessions[0].sessionIds).toEqual(["session-right"]);
  });

  test("refuses to infer when two live agents share a provider and directory", () => {
    const sessions = [
      { provider: "claude", cwd: "~/Work", startedAt: 1000, session: "", sessionIds: [] },
      { provider: "claude", cwd: "~/Work", startedAt: 1500, session: "", sessionIds: [] },
    ];
    inferSessionIdsFromRecent(sessions, [{ provider: "claude", project: "~/Work", ts: 2000, session: "session-ambiguous" }]);
    expect(sessions.map(s => s.sessionIds)).toEqual([[], []]);
  });
});

describe("live session topics", () => {
  test("summarizes several prompts without displaying the newest prompt verbatim", () => {
    const sessions = [
      { provider: "codex", project: "~/nixfred.infomarchy", sessionIds: ["session-a"] },
      { provider: "claude", project: "~/auth-service", sessionIds: ["session-a"] },
      { provider: "codex", project: "~/local-ai", sessionIds: ["session-b"] },
    ];
    const recent = [
      { provider: "codex", session: "session-a", ts: 100, text: "fix scrollbar behavior" },
      { provider: "claude", session: "session-a", ts: 250, text: "review authentication failures" },
      { provider: "codex", session: "session-b", ts: 200, text: "add ollama model controls" },
      { provider: "codex", session: "session-a", ts: 300, text: "the scrolling in past prompts is hard to scroll" },
    ];
    attachSessionTopics(sessions, recent);
    expect(sessions.map(session => [session.topic, session.topicAt])).toEqual([
      ["Fixing Infomarchy scrolling behavior", 300],
      ["Reviewing Auth Service authentication failures", 250],
      ["Building Local AI ollama model", 200],
    ]);
    expect(sessions[0].topic).not.toContain(recent[3].text);
  });

  test("says nothing rather than inventing a topic when no prompts belong to the session", () => {
    // This used to answer "Improving Infomarchy": the default verb plus the
    // directory name. On a worktree named by an id it read "Improving
    // 01M44FH4T8YW63W98ZCHT8FR2N", which is zero information shaped like a
    // summary. An empty topic lets the card show the facts it actually holds.
    const sessions = [{ provider: "codex", project: "~/Infomarchy", sessionIds: [] }];
    attachSessionTopics(sessions, [{ provider: "codex", session: "another", ts: 100, text: "wrong session" }]);
    expect(sessions[0]).toMatchObject({ topic: "", topicAt: 0 });
  });

  test("a topic with no keywords of its own is suppressed, not padded with the project name", () => {
    const sessions = [{ provider: "claude", project: "01M44FH4T8YW63W98ZCHT8FR2N", session: "f1a1be0e-d056-4a37-915a-38cc5e04bc47", sessionIds: ["f1a1be0e-d056-4a37-915a-38cc5e04bc47"] }];
    // Only stop-words: nothing survives scoring, so there is nothing to say.
    attachSessionTopics(sessions, [{ provider: "claude", session: "f1a1be0e-d056-4a37-915a-38cc5e04bc47", ts: 100, text: "please can you just make it work" }]);
    expect(sessions[0].topic).toBe("");
  });

  test("a real prompt still produces a real topic", () => {
    const sessions = [{ provider: "claude", project: "infomarchy", session: "9804b8c2-978c-4b00-960a-dbe56c7ef0d5", sessionIds: ["9804b8c2-978c-4b00-960a-dbe56c7ef0d5"] }];
    attachSessionTopics(sessions, [{ provider: "claude", session: "9804b8c2-978c-4b00-960a-dbe56c7ef0d5", ts: 100, text: "fix the scrolling in the session cards" }]);
    expect(sessions[0].topic).toBe("Fixing Infomarchy scrolling sessions");
  });

  test("cleans and bounds local-model summaries", () => {
    expect(cleanGeneratedSummary("\n**Improving live session summaries.**\nextra ignored words beyond the allowed maximum here"))
      .toBe("Improving live session summaries. extra ignored words beyond");
    expect(localSessionSummary({ project: "~/Infomarchy" }, [{ text: "make a real short summary of live sessions" }]))
      .toBe("Summarizing Infomarchy live sessions");
  });
});

describe("collector security boundaries", () => {
  test("redacts credentials from live-session titles and arguments before framing", () => {
    const titleCredential = ["title", "credential", "value"].join("-");
    const argumentCredential = ["session", "credential", "value"].join("-");
    const rawTitle = `Authorization: Bearer ${titleCredential}`;
    const presentation = sessionPresentation(
      { address: "0xabc", title: rawTitle, class: "test", workspace: { id: 2 } },
      ["aider", "--password", argumentCredential],
    );
    expect(presentation.window.title).toStartWith("Authorization: Bearer ");
    expect(presentation.window.title.length).toBeLessThan(rawTitle.length);
    expect(presentation.args).not.toContain(argumentCredential);
    expect(JSON.stringify(presentation)).not.toContain(titleCredential);
  });

  test("redacts generic credential flags from live-session arguments", () => {
    const separate = sessionPresentation(null, ["tool", "--token", "abcdefghijklmnop"]);
    const assigned = sessionPresentation(null, ["tool", "--api-key=qrstuvwxyzabcdef"]);
    expect(separate.args).toBe("--token [redacted]");
    expect(assigned.args).toBe("--api-key=[redacted]");
    expect(JSON.stringify([separate, assigned])).not.toMatch(/abcdefghijklmnop|qrstuvwxyzabcdef/);
  });

  test("redacts a complete separate credential argv value containing spaces", () => {
    const presentation = sessionPresentation(null, ["tool", "--token", "two word secret"]);
    expect(presentation.args).toBe("--token [redacted]");
    expect(presentation.args).not.toContain("word secret");
  });

  test("redacts complete assigned credential argv values containing spaces", () => {
    for (const flag of ["--token", "--api-key", "--password", "--secret"]) {
      const presentation = sessionPresentation(null, ["tool", `${flag}=two word secret`]);
      expect(presentation.args).toBe(`${flag}=[redacted]`);
      expect(presentation.args).not.toContain("word secret");
    }
  });

  test("reads one opened regular file with byte and no-follow limits", () => {
    const root = join(fixture, "safe-read");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    const link = join(root, "link.txt");
    writeFileSync(target, "bounded content");
    symlinkSync(target, link);
    expect(readRegularFileLimited(target, 64)).toBe("bounded content");
    expect(readRegularFileLimited(target, 4)).toBeNull();
    expect(readRegularFileLimited(link, 64)).toBeNull();
    expect(readRegularFileLimited(root, 64)).toBeNull();
  });

  test("writes state atomically without following a destination symlink", () => {
    const root = join(fixture, "atomic-state");
    const state = join(root, "state");
    const victim = join(root, "victim.txt");
    mkdirSync(state, { recursive: true });
    writeFileSync(victim, "do not overwrite");
    symlinkSync(victim, join(state, "prev-bg.json"));
    expect(writePrivateStateFile(state, "prev-bg.json", "{\"safe\":true}")).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("do not overwrite");
    expect(readFileSync(join(state, "prev-bg.json"), "utf8")).toBe("{\"safe\":true}");
    expect(lstatSync(join(state, "prev-bg.json")).isSymbolicLink()).toBe(false);
    expect(lstatSync(state).mode & 0o077).toBe(0);
  });

  test("rejects excessive JSON depth and node counts", () => {
    expect(parseJsonBounded("[".repeat(20) + "0" + "]".repeat(20), 100, 8)).toBeNull();
    expect(parseJsonBounded(JSON.stringify(Array.from({ length: 50 }, (_, i) => i)), 10, 8)).toBeNull();
    expect(parseJsonBounded('{"ok":[1,2,3]}', 10, 8)).toEqual({ ok: [1, 2, 3] });
  });

  test("frames snapshots into bounded streaming records", () => {
    const framed = frameSnapshot({ value: "x".repeat(50_000), nested: { ok: true } });
    const lines = framed.trim().split("\n").map(line => JSON.parse(line));
    expect(lines.every(line => JSON.stringify(line).length < 65_536)).toBe(true);
    expect(lines.at(-1)).toMatchObject({ v: 1, type: "end" });
    expect(decodeFrames(framed)).toEqual({ value: "x".repeat(512), nested: { ok: true } });
  });
});

describe("prev.json instance files", () => {
  test(" --id writes separate rate-delta files so overlay and wallpaper do not clobber each other", async () => {
    const state = join(fixture, "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(fixture, "keep"), "");

    async function collect(id: string) {
      const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts"), "--id", id], {
        env: { HOME: fixture, USER: "tester", XDG_STATE_HOME: state, PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      decodeFrames(output);
    }

    await collect("bg");
    await collect("overlay");
    expect(existsSync(join(state, "infomarchy", "prev-bg.json"))).toBe(true);
    expect(existsSync(join(state, "infomarchy", "prev-overlay.json"))).toBe(true);
    expect(existsSync(join(state, "infomarchy", "prev.json"))).toBe(false);
  });
});
describe("history collection", () => {
  test("preserves benign credential-related prose", () => {
    const prompts = ["implement password reset flow", "design password recovery flow"];
    expect(prompts.map(safePrompt)).toEqual(prompts);
  });

  test("redacts authorization headers and complete quoted secrets", () => {
    const sanitized = safePrompt('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.private-signature password: "two word secret"');
    expect(sanitized).toBe("Authorization: Bearer [redacted] password: [redacted]");
    expect(sanitized).not.toContain("private-signature");
    expect(sanitized).not.toContain("word secret");
  });

  test("parses Grok prompts and redacts secrets from recent tasks", async () => {
    const grokDir = join(historyFixture, ".grok", "sessions", encodeURIComponent(join(historyFixture, "project")));
    mkdirSync(grokDir, { recursive: true });
    const timestamp = new Date().toISOString();
    writeFileSync(join(grokDir, "prompt_history.jsonl"), [
      JSON.stringify({ timestamp, session_id: "session-a", prompt: "deploy with api key: super-secret-value", is_bash: false }),
      JSON.stringify({ timestamp, session_id: "session-a", prompt: "then check status", is_bash: false }),
      JSON.stringify({ timestamp, session_id: "session-b", prompt: "use ntn_abcdefghijklmnopqrstuvwxyz", is_bash: false }),
    ].join("\n"));

    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: historyFixture, USER: "tester", XDG_STATE_HOME: join(historyFixture, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);

    expect(snap.ai.providers.grok.sessions).toBe(2);
    expect(snap.ai.counts.grok.today).toBe(3);
    expect(snap.ai.recent.map((entry: any) => entry.text)).toEqual([
      "deploy with api key: [redacted]",
      "then check status",
      "use ntn_[redacted]",
    ]);
  });

  test("counts Grok 1.x session directories and honours GROK_HOME", async () => {
    // Grok >= 1.0 gives every session its own directory beside the shared
    // prompt_history.jsonl, so a session that has not been prompted yet — and
    // a long project path recorded in .cwd — are both invisible to history.
    const root = join(testRoot, "grok-home");
    const group = join(root, "sessions", "workspace-a1b2c3");
    mkdirSync(join(group, "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000"), { recursive: true });
    mkdirSync(join(group, "0199aaaa-bbbb-7ccc-8ddd-eeeeffff1111"), { recursive: true });
    writeFileSync(join(group, ".cwd"), "/srv/very/long/workspace\n");
    writeFileSync(join(group, "prompt_history.jsonl"), JSON.stringify({
      timestamp: new Date().toISOString(),
      session_id: "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000",
      prompt: "rewrite the collector",
      is_bash: false,
    }));

    const home = join(testRoot, "grok-home-empty");
    mkdirSync(home, { recursive: true });
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: home, USER: "tester", GROK_HOME: root, XDG_STATE_HOME: join(home, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);

    expect(snap.ai.providers.grok.sessions).toBe(2);
    expect(snap.ai.counts.grok.today).toBe(1);
    expect(snap.ai.recent[0]).toMatchObject({
      provider: "grok",
      session: "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000",
      project: "/srv/very/long/workspace",
      text: "rewrite the collector",
    });
  });

  test("reads Hermes sessions from a fake state.db and skips cron", async () => {
    const hermesHome = join(testRoot, "hermes-home");
    mkdirSync(hermesHome, { recursive: true });
    const db = new Database(join(hermesHome, "state.db"));
    db.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT, title TEXT, cwd TEXT,
      last_activity_at REAL, archived INTEGER, hidden INTEGER
    )`);
    db.run(`CREATE TABLE messages (
      id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT,
      timestamp REAL, active INTEGER
    )`);
    const nowSec = Date.now() / 1000;
    db.run(`INSERT INTO sessions VALUES ('20260907_154615_0a2b78', 'cli', 'Fix the dashboard', '/tmp/proj', ?, 0, 0)`, [nowSec]);
    db.run(`INSERT INTO sessions VALUES ('cron_37d543206d2c_20260907', 'cron', 'nightly curator', NULL, ?, 0, 0)`, [nowSec]);
    db.run(`INSERT INTO sessions VALUES ('20260907_hidden0001', 'cli', 'hidden', '/tmp/proj', ?, 0, 1)`, [nowSec]);
    db.run(`INSERT INTO messages (session_id, role, content, timestamp, active) VALUES
      ('20260907_154615_0a2b78', 'user', 'please fix the dashboard tokens', ?, 1)`, [nowSec - 10]);
    db.run(`INSERT INTO messages (session_id, role, content, timestamp, active) VALUES
      ('20260907_154615_0a2b78', 'user', 'and show each prompt like Claude', ?, 1)`, [nowSec]);
    db.run(`INSERT INTO messages (session_id, role, content, timestamp, active) VALUES
      ('cron_37d543206d2c_20260907', 'user', 'nightly should not appear', ?, 1)`, [nowSec]);
    db.close();

    const home = join(testRoot, "hermes-empty-home");
    mkdirSync(home, { recursive: true });
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: home, USER: "tester", HERMES_HOME: hermesHome, XDG_STATE_HOME: join(home, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);
    expect(snap.ai.providers.hermes).toMatchObject({ present: true, sessions: 1 });
    expect(snap.ai.recent.filter((entry: any) => entry.provider === "hermes")).toEqual([
      expect.objectContaining({
        provider: "hermes",
        session: "20260907_154615_0a2b78",
        project: "/tmp/proj",
        text: "and show each prompt like Claude",
      }),
      expect.objectContaining({
        provider: "hermes",
        session: "20260907_154615_0a2b78",
        project: "/tmp/proj",
        text: "please fix the dashboard tokens",
      }),
    ]);
  });

  test("reads the Grok Bot roster without opening a transcript", async () => {
    const root = join(testRoot, "grok-bot");
    const persistence = join(root, ".config", "Grok Bot", "sand-client-persistence");
    mkdirSync(persistence, { recursive: true });
    const account = "sand.client.slice.account.oauth%7Cuser_1";
    const stamp = Date.now() - 60_000;
    writeFileSync(join(persistence, encodeBase32(account + ".roster.last-roster") + ".blob"), JSON.stringify({
      schemaVersion: 2,
      value: {
        rows: [
          { id: "14132727-3b9d-4f83-be58-8094b3f861ff", name: "Chief of Staff", lastEntry: { kind: "text", text: "**Docker:** enabled `docker.service`\nand verified it" }, unreadCount: 2, hasUnread: true, lastActivityAt: stamp },
          { id: "8def009d-7484-4ac4-a961-d49a32305685", name: "QA Engineer", lastEntry: { kind: "text", text: "waiting on you" }, unreadCount: 0, awaitingUserResponse: true, lastActivityAt: stamp - 1000 },
          { id: "nope", name: "", lastEntry: {}, lastActivityAt: stamp },
        ],
      },
    }));
    writeFileSync(join(persistence, encodeBase32(account + ".selection.last-agent") + ".blob"), JSON.stringify({
      schemaVersion: 1, value: { agentId: "8def009d-7484-4ac4-a961-d49a32305685" },
    }));
    // A transcript slice sits in the same directory and must be left alone.
    writeFileSync(join(persistence, encodeBase32(account + ".transcript.replicas.14132727") + ".blob"), JSON.stringify({
      schemaVersion: 1, value: { entries: [{ kind: "message", role: "user", content: "my private conversation" }] },
    }));

    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: root, USER: "tester", XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);

    expect(snap.ai.providers.grokBot).toMatchObject({ present: true, sessions: 2, unread: 2, awaiting: 1, selected: "8def009d-7484-4ac4-a961-d49a32305685" });
    expect(snap.ai.providers.grokBot.bots.map((bot: any) => bot.name)).toEqual(["Chief of Staff", "QA Engineer"]);
    expect(snap.ai.providers.grokBot.bots[0].lastText).toBe("Docker: enabled docker.service and verified it");
    expect(JSON.stringify(snap)).not.toContain("my private conversation");
  });

  test("parses OpenCode user prompts, sessions, projects, and redacts secrets", async () => {
    const root = join(testRoot, "opencode");
    const data = join(root, "data");
    const dbDir = join(data, "opencode");
    mkdirSync(dbDir, { recursive: true });
    const db = new Database(join(dbDir, "opencode.db"));
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.query("INSERT INTO session VALUES (?, ?)").run("ses_test12345", join(root, "project"));
    db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("msg_1", "ses_test12345", Date.now(), JSON.stringify({ role: "user" }));
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("part_1", "msg_1", "ses_test12345", Date.now(), JSON.stringify({ type: "text", text: "inspect with password: very-secret-value" }));
    db.close();

    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: root, USER: "tester", XDG_DATA_HOME: data, XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);

    expect(snap.ai.providers.opencode).toEqual({ present: true, prompts: 1, sessions: 1 });
    expect(snap.ai.recent[0]).toMatchObject({
      provider: "opencode",
      session: "ses_test12345",
      project: "~/project",
      text: "inspect with password: [redacted]",
    });
    rmSync(root, { recursive: true, force: true });
  });

  test("parses Pi user prompts from session JSONL and redacts secrets", async () => {
    expect(piSessionIdFromName("2026-09-07T03-41-23-789Z_01a079f4-d5cd-7401-b539-8d9e6d780c9f.jsonl"))
      .toBe("01a079f4-d5cd-7401-b539-8d9e6d780c9f");
    expect(piUserText({ role: "user", content: "plain" })).toBe("plain");
    expect(piUserText({ role: "user", content: [{ type: "text", text: "hello" }, { type: "image", data: "x" }] })).toBe("hello");

    const root = join(testRoot, "pi-home");
    const dir = join(root, ".pi", "agent", "sessions", "--home-tester-Work--");
    mkdirSync(dir, { recursive: true });
    const id = "01a079f4-d5cd-7401-b539-8d9e6d780c9f";
    const ts = Date.now();
    writeFileSync(join(dir, `2026-09-07T03-41-23-789Z_${id}.jsonl`), [
      JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(ts).toISOString(), cwd: join(root, "Work") }),
      JSON.stringify({ type: "message", id: "m1", timestamp: new Date(ts).toISOString(), message: { role: "user", content: [{ type: "text", text: "inspect with password: very-secret-value" }], timestamp: ts } }),
      JSON.stringify({ type: "message", id: "m2", timestamp: new Date(ts + 1).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: ts + 1 } }),
    ].join("\n") + "\n");

    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: root, USER: "tester", XDG_STATE_HOME: join(root, "state"), PATH: "/usr/bin:/bin", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_CONTAINERS: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);
    expect(snap.ai.providers.pi).toEqual({ present: true, prompts: 1, sessions: 1 });
    expect(snap.ai.recent[0]).toMatchObject({
      provider: "pi",
      session: id,
      project: "~/Work",
      text: "inspect with password: [redacted]",
    });
    rmSync(root, { recursive: true, force: true });
  });
});

// Synthetic turn_completed lines with the key set of a real Grok CLI 1.0.24
// updates.jsonl record. No field holds prompt or tool text.
type GrokTurnModel = { input: number; cached: number; output: number; reasoning?: number };
function grokTurnLine(sid: string, pid: string, ms: number, m: Record<string, GrokTurnModel>, stop = "end_turn"): string {
  const models = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, {
    inputTokens: v.input, outputTokens: v.output, totalTokens: v.input + v.output, cachedReadTokens: v.cached,
    cacheCreationTokens: 0, reasoningTokens: v.reasoning ?? 0, modelCalls: 1, apiDurationMs: 900, costUsdTicks: 1000,
  }]));
  const sum = (f: string) => Object.values(models).reduce((s: number, x: any) => s + x[f], 0);
  return JSON.stringify({ timestamp: Math.floor(ms / 1000), method: "_x.ai/session/update", params: {
    sessionId: sid,
    update: { sessionUpdate: "turn_completed", prompt_id: pid, stop_reason: stop, usage: {
      inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), totalTokens: sum("totalTokens"),
      cachedReadTokens: sum("cachedReadTokens"), cacheCreationTokens: 0, reasoningTokens: sum("reasoningTokens"),
      modelCalls: 1, apiDurationMs: 900, costUsdTicks: 1000, modelUsage: models, numTurns: 1,
    }, elapsed_ms: 1000 },
    _meta: { eventId: "e-" + pid, agentTimestampMs: ms },
  } });
}
const GROK_SID = "01a0aaaa-0000-7000-8000-000000000001";

describe("Grok per-turn usage", () => {
  const stamp = Date.UTC(2026, 8, 10, 12);
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute).getTime();
  const days = [at(6, 0), at(7, 0), at(8, 0)].map(localDayKey);
  const fold = (entry: any, text: string, seen = new Set<string>(), sid = GROK_SID) =>
    foldGrokTurnsChunk(entry, Buffer.from(text), sid, seen, days, stamp);
  const dayTotal = (entry: any, day: string) => Object.values(entry.days[day] || {}).reduce((s: number, x: any) => s + x, 0);

  test("each turn is summed once, and values that fall between turns still add up", () => {
    const turns = [
      { input: 108_120, cached: 100_000, output: 1_000 },
      { input: 131_853, cached: 120_000, output: 2_000 },
      { input: 94_103, cached: 90_000, output: 500 },
    ];
    const entry = emptyGrokFileEntry();
    const text = turns.map((t, i) => grokTurnLine(GROK_SID, "p-" + i, at(7, 10 + i), { "grok-4.6-build": t })).join("\n") + "\n";
    expect(fold(entry, text)).toBe(Buffer.byteLength(text));
    expect(entry.turns).toBe(3);
    expect(dayTotal(entry, days[1])).toBe(9_120 + 13_853 + 4_603);
    expect(entry.lifetime["grok-4.6-build"]).toEqual({ inputTokens: 24_076, outputTokens: 3_500, cacheReadInputTokens: 310_000, cacheCreationInputTokens: 0 });
  });

  test("Grok JSON spacing does not change usage or deduplication", () => {
    const entry = emptyGrokFileEntry();
    const line = grokTurnLine(GROK_SID, "spaced", at(7, 10), { m: { input: 11, cached: 3, output: 2 } });
    const spaced = line.replace('"sessionUpdate":', '"sessionUpdate" \t: ');
    fold(entry, spaced + "\n" + spaced + "\n");
    expect(entry.turns).toBe(1);
    expect(dayTotal(entry, days[1])).toBe(10);
  });

  test("a turn goes into the local day it completed", () => {
    const entry = emptyGrokFileEntry();
    fold(entry, [
      grokTurnLine(GROK_SID, "p-1", at(6, 23, 50), { m: { input: 1_000, cached: 0, output: 10 } }),
      grokTurnLine(GROK_SID, "p-2", at(7, 0, 10), { m: { input: 2_000, cached: 0, output: 20 } }),
    ].join("\n") + "\n");
    expect(entry.days[days[0]]).toEqual({ m: 1_010 });
    expect(entry.days[days[1]]).toEqual({ m: 2_020 });
  });

  test("a prompt_id is counted once, in one chunk, across chunks and across files", () => {
    const line = grokTurnLine(GROK_SID, "p-dup", at(7, 9), { m: { input: 500, cached: 0, output: 5 } }) + "\n";
    const seen = new Set<string>();
    const entry = emptyGrokFileEntry();
    fold(entry, line + line, seen);
    fold(entry, line, seen);
    expect(entry.turns).toBe(1);
    expect(dayTotal(entry, days[1])).toBe(505);
    // A copy in another session file, as a fork might write it.
    const other = emptyGrokFileEntry();
    fold(other, grokTurnLine("01a0bbbb-0000-7000-8000-000000000002", "p-dup", at(7, 9), { m: { input: 500, cached: 0, output: 5 } }) + "\n", seen, "01a0bbbb-0000-7000-8000-000000000002");
    expect(other.turns).toBe(0);
    // The ids persist, so a later pass rebuilds the same set.
    expect(entry.ids).toHaveLength(1);
  });

  test("only a well-formed turn_completed record of this session counts", () => {
    const usage = { inputTokens: 9_000, outputTokens: 900, cachedReadTokens: 0, cacheCreationTokens: 0, totalTokens: 9_900 };
    const base = { timestamp: Math.floor(at(7, 11) / 1000), method: "_x.ai/session/update" };
    const lines = [
      // Tool output quoting a turn record: the quoted copy is escaped.
      JSON.stringify({ ...base, params: { sessionId: GROK_SID, update: { sessionUpdate: "tool_call_update", content: [{ text: grokTurnLine(GROK_SID, "p-quoted", at(7, 11), { m: { input: 9_000, cached: 0, output: 900 } }) }] } } }),
      // Usage-shaped fields beside the exact needle bytes, in a record that is not a turn.
      JSON.stringify({ ...base, params: { sessionId: GROK_SID, update: { sessionUpdate: "tool_call_update", prompt_id: "p-nested", usage, rawOutput: { sessionUpdate: "turn_completed" } } } }),
      JSON.stringify({ ...base, params: { sessionId: GROK_SID, update: { sessionUpdate: "turn_completed", prompt_id: "p-no-usage", stop_reason: "end_turn" } } }),
      JSON.stringify({ ...base, method: "session/update", params: { sessionId: GROK_SID, update: { sessionUpdate: "turn_completed", prompt_id: "p-method", usage } } }),
      grokTurnLine("01a0cccc-0000-7000-8000-000000000003", "p-other-session", at(7, 11), { m: { input: 9_000, cached: 0, output: 900 } }),
      grokTurnLine(GROK_SID, "p-future", stamp + 3_600_000, { m: { input: 9_000, cached: 0, output: 900 } }),
      grokTurnLine(GROK_SID, "p-long", at(7, 11), { m: { input: 9_000, cached: 0, output: 900 } }).replace('"method"', `"pad":"${"x".repeat(17_000)}","method"`),
      grokTurnLine(GROK_SID, "p-cancelled", at(7, 12), { m: { input: 3_000, cached: 1_000, output: 30 } }, "cancelled"),
    ];
    const entry = emptyGrokFileEntry();
    fold(entry, lines.join("\n") + "\n");
    expect(entry.turns).toBe(1);
    expect(entry.days[days[1]]).toEqual({ m: 2_030 });
    const nested = JSON.parse(lines[1]);
    expect(grokTurnFromUpdate(nested, GROK_SID, stamp)).toBeNull();
    expect(grokTurnFromUpdate(JSON.parse(lines[7]), "", stamp)).toBeNull();
  });

  test("burn leaves cache reads out and keeps them in lifetime", () => {
    const turn = grokTurnFromUpdate(JSON.parse(grokTurnLine(GROK_SID, "p-1", at(7, 8), {
      "grok-4.6-build": { input: 2_557_090, cached: 2_549_376, output: 2_322, reasoning: 1_701 },
    })), GROK_SID, stamp);
    expect(turn?.models["grok-4.6-build"]).toEqual({ inputTokens: 7_714, outputTokens: 2_322, cacheReadInputTokens: 2_549_376, cacheCreationInputTokens: 0 });
    const entry = emptyGrokFileEntry();
    fold(entry, grokTurnLine(GROK_SID, "p-1", at(7, 8), { "grok-4.6-build": { input: 2_557_090, cached: 2_549_376, output: 2_322, reasoning: 1_701 } }) + "\n");
    expect(dayTotal(entry, days[1])).toBe(10_036);
    const clamped = grokTurnFromUpdate(JSON.parse(grokTurnLine(GROK_SID, "p-2", at(7, 8), { m: { input: 100, cached: 400, output: 7 } })), GROK_SID, stamp);
    expect(clamped?.models.m.inputTokens).toBe(0);
  });

  test("two models in one turn each get their share, and a turn without modelUsage is filed under grok", () => {
    const entry = emptyGrokFileEntry();
    const line = grokTurnLine(GROK_SID, "p-1", at(7, 8), { a: { input: 1_000, cached: 400, output: 10 }, b: { input: 300, cached: 0, output: 3 } });
    const bare = JSON.parse(grokTurnLine(GROK_SID, "p-2", at(7, 9), { x: { input: 50, cached: 0, output: 5 } }));
    delete bare.params.update.usage.modelUsage;
    fold(entry, line + "\n" + JSON.stringify(bare) + "\n");
    expect(entry.days[days[1]]).toEqual({ a: 610, b: 303, grok: 55 });
    expect(dayTotal(entry, days[1])).toBe(968);
  });

  test("a partial last line is left for the next read", () => {
    const first = grokTurnLine(GROK_SID, "p-1", at(7, 8), { m: { input: 100, cached: 0, output: 1 } }) + "\n";
    const second = grokTurnLine(GROK_SID, "p-2", at(7, 9), { m: { input: 200, cached: 0, output: 2 } });
    const entry = emptyGrokFileEntry();
    const seen = new Set<string>();
    expect(fold(entry, first + second.slice(0, 40), seen)).toBe(Buffer.byteLength(first));
    expect(entry.turns).toBe(1);
    expect(fold(entry, second + "\n", seen)).toBe(Buffer.byteLength(second) + 1);
    expect(dayTotal(entry, days[1])).toBe(303);
  });

  test("a line longer than the chunk is dropped without stalling the reader", () => {
    const first = grokTurnLine(GROK_SID, "p-1", at(7, 8), { m: { input: 100, cached: 0, output: 1 } }) + "\n";
    const last = grokTurnLine(GROK_SID, "p-2", at(7, 9), { m: { input: 200, cached: 0, output: 2 } }) + "\n";
    const file = Buffer.from(first + JSON.stringify({ pad: "y".repeat(2 * 1024 * 1024) }) + "\n" + last);
    const entry = emptyGrokFileEntry();
    const seen = new Set<string>();
    let skipped = false, reads = 0;
    while (entry.offset < file.length && reads++ < 16) {
      const consumed = foldGrokTurnsChunk(entry, file.subarray(entry.offset, entry.offset + 1024 * 1024), GROK_SID, seen, days, stamp);
      skipped ||= entry.skip;
      entry.offset += consumed;
      if (!consumed) break;
    }
    expect(entry.offset).toBe(file.length);
    expect(skipped).toBe(true);
    expect(entry.skip).toBe(false);
    expect(entry.turns).toBe(2);
  });

  test("the newest sessions are kept past the cap, by mtime", () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ path: "s" + i, mtimeMs: i === 0 ? 9e12 : i }));
    const kept = newestGrokFiles(files, 256);
    expect(kept).toHaveLength(256);
    expect(kept[0].path).toBe("s0");
    expect(kept.map(f => f.path)).not.toContain("s1");
  });

  test("the prev entries stay inside the prev file's parse budget, newest first", () => {
    const dayKeys = Array.from({ length: 7 }, (_, i) => `2026-09-0${i + 1}`);
    const models = Array.from({ length: 17 }, (_, i) => "model-" + i);
    const entries: Array<[string, any]> = Array.from({ length: 256 }, (_, i) => {
      const entry = emptyGrokFileEntry(1000 + i);
      entry.offset = 5_000_000; entry.turns = 512;
      entry.ids = Array.from({ length: 512 }, (_, j) => (i * 1000 + j).toString(36));
      for (const m of models) entry.lifetime[m] = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 1, cacheCreationInputTokens: 0 };
      for (const d of [...dayKeys, "2025-01-01"]) entry.days[d] = Object.fromEntries(models.map(m => [m, 1]));
      return ["/grok/sessions/g/session-" + i + "/updates.jsonl", entry];
    });
    const out = grokUsageFilesForPrev(entries, dayKeys);
    expect(out.v).toBe("grok-usage-v4");
    const text = JSON.stringify({ grokUsageFiles: out, topicSummaries: {}, sessionNotifications: [] });
    expect(text.length).toBeLessThan(2 * 1024 * 1024);
    expect(parseJsonBounded(text)).not.toBeNull();
    const first = out.files[entries[0][0]];
    expect(first.days["2025-01-01"]).toBeUndefined();
    expect(grokEntryFromPrev(first)?.ids).toHaveLength(512);
    // Anything out of shape is dropped, and the file is read again from the start.
    expect(grokEntryFromPrev({ ...first, offset: -1 })).toBeNull();
    expect(grokEntryFromPrev({ ...first, ids: "A,b" })).toBeNull();
    expect(grokEntryFromPrev({ ...first, days: { "2026-09-01": { m: "5" } } })).toBeNull();
    expect(grokEntryFromPrev({ ...first, lifetime: { m: { inputTokens: 1 } } })).toBeNull();
  });
});

describe("Grok per-turn usage in a real collector run", () => {
  const dayStart = () => new Date(Date.now()).setUTCHours(0, 0, 0, 0);
  const todayAt = (i: number) => Math.min(dayStart() + i * 1000, Date.now());
  async function run(root: string): Promise<any> {
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { TZ: "UTC", HOME: root, USER: "tester", GROK_HOME: join(root, ".grok"), XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const snap = decodeFrames(await new Response(proc.stdout).text());
    expect(await proc.exited).toBe(0);
    return snap;
  }
  const prevOf = (root: string) => JSON.parse(readFileSync(join(root, "state", "infomarchy", "prev-bg.json"), "utf8"));
  function session(root: string, sid = GROK_SID): string {
    const dir = join(root, ".grok", "sessions", "proj", sid);
    mkdirSync(dir, { recursive: true });
    return join(dir, "updates.jsonl");
  }

  test("turns with falling values become the local row, today and lifetime", async () => {
    const root = join(testRoot, "grok-turns");
    const path = session(root);
    const turns = [
      { input: 108_120, cached: 100_000, output: 1_000 },
      { input: 131_853, cached: 120_000, output: 2_000 },
      { input: 94_103, cached: 90_000, output: 500 },
    ];
    writeFileSync(path, turns.map((t, i) => grokTurnLine(GROK_SID, "p-" + i, todayAt(i + 1), { "grok-4.6-build": t })).join("\n") + "\n");
    const grok = (await run(root)).ai.usage.grok;
    expect(grok.tierLabel).toBe("local");
    expect(grok.todayTotalTokens).toBe(27_576);
    expect(grok.models[0]).toMatchObject({ id: "grok-4.6-build", todayTokens: 27_576 });
    expect(grok.modelUsage["grok-4.6-build"]).toMatchObject({ inputTokens: 24_076, outputTokens: 3_500, cacheReadInputTokens: 310_000 });
    expect(grok.totalSessions).toBe(1);
    rmSync(root, { recursive: true, force: true });
  });

  test("a session with no turn usage keeps the session-count row", async () => {
    const root = join(testRoot, "grok-no-usage");
    writeFileSync(session(root), JSON.stringify({ timestamp: Math.floor(todayAt(1) / 1000), method: "_x.ai/session/update", params: {
      sessionId: GROK_SID, update: { sessionUpdate: "turn_completed", prompt_id: "p-1", stop_reason: "end_turn" } } }) + "\n");
    const grok = (await run(root)).ai.usage.grok;
    expect(grok.hasTokenData).toBe(false);
    expect(grok.tierLabel).not.toBe("local");
    rmSync(root, { recursive: true, force: true });
  });

  test("only new bytes are read, and a line still being written is read once whole", async () => {
    const root = join(testRoot, "grok-incremental");
    const path = session(root);
    const line = (i: number) => grokTurnLine(GROK_SID, "p-" + i, todayAt(i), { m: { input: 1_000 * i, cached: 0, output: i } });
    writeFileSync(path, line(1) + "\n" + line(2) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(3_003);
    const offset = () => prevOf(root).grokUsageFiles.files[path].offset;
    expect(offset()).toBe(lstatSync(path).size);
    appendFileSync(path, line(3) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(6_006);
    expect(offset()).toBe(lstatSync(path).size);
    const fourth = line(4);
    appendFileSync(path, fourth.slice(0, 50));
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(6_006);
    expect(offset()).toBe(lstatSync(path).size - 50);
    appendFileSync(path, fourth.slice(50) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(10_010);
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(10_010);
    rmSync(root, { recursive: true, force: true });
  });

  test("a replaced or truncated session file is counted again from its new content", async () => {
    const root = join(testRoot, "grok-replaced");
    const path = session(root);
    const line = (id: string, input: number) => grokTurnLine(GROK_SID, id, todayAt(5), { m: { input, cached: 0, output: 0 } });
    writeFileSync(path, line("p-1", 1_000) + "\n" + line("p-2", 2_000) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(3_000);
    // A new inode, longer than what was read before.
    writeFileSync(path + ".new", [line("p-3", 10), line("p-4", 20), line("p-5", 30), line("p-6", 40)].join("\n") + "\n");
    renameSync(path + ".new", path);
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(100);
    // The same inode, cut shorter in place.
    writeFileSync(path, line("p-7", 7) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(7);
    rmSync(root, { recursive: true, force: true });
  });

  test("a turn copied into another session file is counted once, in the same pass or a later one", async () => {
    const root = join(testRoot, "grok-copied");
    const child = "01a0abab-0000-7000-8000-000000000005";
    const line = (sid: string) => grokTurnLine(sid, "p-shared", todayAt(1), { m: { input: 800, cached: 0, output: 8 } });
    writeFileSync(session(root), line(GROK_SID) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(808);
    writeFileSync(session(root, child), line(child) + "\n" + grokTurnLine(child, "p-own", todayAt(2), { m: { input: 90, cached: 0, output: 0 } }) + "\n");
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(898);
    rmSync(join(root, "state"), { recursive: true, force: true });
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(898);
    rmSync(root, { recursive: true, force: true });
  });

  test("a pass reads a bounded amount, newest session first, and catches up later", async () => {
    const root = join(testRoot, "grok-budget");
    const older = session(root, "01a0dddd-0000-7000-8000-000000000004");
    const newer = session(root);
    const pad = JSON.stringify({ pad: "z".repeat(8 * 1024) }) + "\n";
    writeFileSync(older, pad.repeat(2_112) + grokTurnLine("01a0dddd-0000-7000-8000-000000000004", "p-old", todayAt(1), { m: { input: 700, cached: 0, output: 0 } }) + "\n");
    writeFileSync(newer, grokTurnLine(GROK_SID, "p-new", todayAt(2), { m: { input: 50, cached: 0, output: 0 } }) + "\n");
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(older, past, past);
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(50);
    let total = 0;
    for (let i = 0; i < 4 && total !== 750; i++) total = (await run(root)).ai.usage.grok.todayTotalTokens;
    expect(total).toBe(750);
    rmSync(root, { recursive: true, force: true });
  });

  test("today's session is counted when more than 256 older sessions exist", async () => {
    const root = join(testRoot, "grok-many");
    const past = new Date(Date.now() - 86_400_000);
    const old = (i: number) => {
      const path = session(root, `01a0eeee-0000-7000-8000-${String(i).padStart(12, "0")}`);
      writeFileSync(path, "");
      utimesSync(path, past, past);
    };
    // Created in the middle, today's session is past the 256th entry whether
    // the filesystem lists oldest first (btrfs) or newest first (tmpfs).
    for (let i = 0; i < 300; i++) old(i);
    writeFileSync(session(root, "01a0ffff-0000-7000-8000-000000000000"), grokTurnLine("01a0ffff-0000-7000-8000-000000000000", "p-1", todayAt(1), { m: { input: 42, cached: 0, output: 0 } }) + "\n");
    for (let i = 300; i < 600; i++) old(i);
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(42);
    rmSync(root, { recursive: true, force: true });
  });

  test("a record cached by an earlier version is not reused", async () => {
    const root = join(testRoot, "grok-salt");
    const path = session(root);
    const state = join(root, "state", "infomarchy");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(path, grokTurnLine(GROK_SID, "p-1", todayAt(1), { "grok-4.6-build": { input: 2_557_090, cached: 2_549_376, output: 2_322, reasoning: 1_701 } }) + "\n");
    const file = lstatSync(path);
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(join(state, "prev-bg.json"), JSON.stringify({
      grokLocalUsage: { identity: "1", record: { name: "Grok", ready: true, todayTotalTokens: 5_108_824, limits: [] } },
      grokUsageFiles: { v: "grok-usage-v3", files: { [path]: { ino: file.ino, offset: file.size, skip: false, turns: 1, ids: "", lifetime: {}, days: { [today]: { m: 5_108_824 } } } } },
    }));
    expect((await run(root)).ai.usage.grok.todayTotalTokens).toBe(10_036);
    const written = prevOf(root);
    expect(written.grokLocalUsage).toBeUndefined();
    expect(written.grokUsageFiles.v).toBe("grok-usage-v4");
    rmSync(root, { recursive: true, force: true });
  });

  test("a file already read is not read again, and its earlier day stays in the daily series", async () => {
    const root = join(testRoot, "grok-cached-day");
    const path = session(root);
    const state = join(root, "state", "infomarchy");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    // The file holds a turn from today, but the entry says it was read to the end.
    writeFileSync(path, grokTurnLine(GROK_SID, "p-1", todayAt(1), { m: { input: 999, cached: 0, output: 0 } }) + "\n");
    const file = lstatSync(path);
    const yesterday = new Date(dayStart() - 3_600_000).toISOString().slice(0, 10);
    writeFileSync(join(state, "prev-bg.json"), JSON.stringify({ grokUsageFiles: { v: "grok-usage-v4", files: { [path]: {
      ino: file.ino, offset: file.size, skip: false, turns: 1, ids: "abc",
      lifetime: { m: { inputTokens: 500, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
      days: { [yesterday]: { m: 500 } },
    } } } }));
    const snap = await run(root);
    const grok = snap.ai.usage.grok;
    expect(grok.todayTotalTokens).toBe(0);
    expect(grok.dailyTokens[snap.ai.usageDays.indexOf(yesterday)]).toBe(500);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("degrading instead of crashing", () => {
  const guard = join(import.meta.dir, ".test-fixture-guards");
  afterAll(() => rmSync(guard, { recursive: true, force: true }));

  test("a literal % in a grok project dir does not throw", () => {
    // decodeURIComponent("100%home") throws — this used to abort the whole snapshot.
    expect(decodeProjectDir("100%home%2Fpi")).toBe("100%home%2Fpi");
    expect(decodeProjectDir("%2Fhome%2Fdev")).toBe("/home/dev");
  });

  test("oversized JSONL history keeps its tail rather than disappearing", () => {
    mkdirSync(guard, { recursive: true });
    const path = join(guard, "history.jsonl");
    const line = JSON.stringify({ timestamp: 1, display: "x".repeat(200) }) + "\n";
    let text = "";
    while (Buffer.byteLength(text) < 40 * 1024) text += line;
    text += JSON.stringify({ timestamp: 2, display: "NEWEST" }) + "\n";
    writeFileSync(path, text);
    // Under the cap: whole file.
    expect(readHistoryTail(path, 8 * 1024 * 1024)!.length).toBe(text.length);
    // Over the cap: the newest entries survive, and no partial first line leaks.
    const tail = readHistoryTail(path, 4 * 1024)!;
    expect(tail).toContain("NEWEST");
    expect(tail.length).toBeLessThan(text.length);
    for (const row of tail.split("\n").filter(Boolean)) expect(() => JSON.parse(row)).not.toThrow();
  });

  test("dropPartialFirstLine discards a truncated leading record", () => {
    expect(dropPartialFirstLine('mp":1}\n{"ok":true}\n')).toBe('{"ok":true}\n');
    expect(dropPartialFirstLine("no newline at all")).toBe("");
  });
});

describe("codex project resolution", () => {
  const codex = join(import.meta.dir, ".test-fixture-codex");
  afterAll(() => rmSync(codex, { recursive: true, force: true }));

  test("reads the session id out of a rollout filename", () => {
    expect(rolloutSessionId("rollout-2026-08-30T17-03-16-01a0547b-d5fb-7923-afd8-5e3a8ee3e715.jsonl"))
      .toBe("01a0547b-d5fb-7923-afd8-5e3a8ee3e715");
    expect(rolloutSessionId("history.jsonl")).toBe("");
  });

  test("extracts cwd from the session_meta header only", () => {
    expect(rolloutCwd('{"type":"session_meta","payload":{"session_id":"x","cwd":"/home/dev/Projects/thing"}}\n{"cwd":"/wrong"}'))
      .toBe("/home/dev/Projects/thing");
    expect(rolloutCwd('{"payload":{"cwd":"/tmp/a b"}}')).toBe("/tmp/a b");
    expect(rolloutCwd("not json")).toBe("");
  });

  test("reads only the head of a large rollout file", () => {
    mkdirSync(codex, { recursive: true });
    const path = join(codex, "rollout-2026-01-01T00-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    writeFileSync(path, '{"type":"session_meta","payload":{"cwd":"/home/dev/Work"}}\n' + "z".repeat(512 * 1024));
    const head = readRegularFileHead(path, 4096)!;
    expect(head.length).toBe(4096);
    expect(rolloutCwd(head)).toBe("/home/dev/Work");
  });
});

describe("topic cache never pins its own failure", () => {
  test("a hit requires a real summary", () => {
    expect(topicCacheHit({ v: 2, fingerprint: "f", model: "m", summary: "Fixing the thing" }, "f", "m")).toBe("Fixing the thing");
    expect(topicCacheHit({ v: 2, fingerprint: "f", model: "m", failedAt: 1 }, "f", "m")).toBe("");
    expect(topicCacheHit({ v: 2, fingerprint: "f", model: "other", summary: "s" }, "f", "m")).toBe("");
  });

  test("pre-fix cache entries are discarded, not served forever", () => {
    // Written before the failure marker existed: a local fallback parked in
    // `summary` as though the model had produced it. No version stamp.
    const poisoned = { fingerprint: "f", model: "m", summary: "Improving Pi now nixfred", checkedAt: 1 };
    expect(topicCacheHit(poisoned, "f", "m")).toBe("");
    expect(topicRetryBlocked(poisoned, "f", "m", 2)).toBe(false);
  });

  test("a failed generate backs off, then retries", () => {
    const failed = { v: 2, fingerprint: "f", model: "m", failedAt: 1000 };
    expect(topicRetryBlocked(failed, "f", "m", 1000 + 30_000)).toBe(true);
    expect(topicRetryBlocked(failed, "f", "m", 1000 + 61_000)).toBe(false);
    // New prompts mean a new fingerprint — always retry.
    expect(topicRetryBlocked(failed, "different", "m", 1000 + 1)).toBe(false);
  });

  test("prunes dead sessions so prev-*.json cannot grow without bound", () => {
    const cache: Record<string, any> = {};
    for (let i = 0; i < 300; i++) cache[`claude:dead-${i}`] = { summary: "s", checkedAt: i };
    cache["claude:alive"] = { summary: "live", checkedAt: 0 };
    const pruned = pruneTopicCache(cache, new Set(["claude:alive"]), 64);
    expect(Object.keys(pruned).length).toBe(64);
    // The live session survives even though it has the oldest timestamp.
    expect(pruned["claude:alive"]).toBeTruthy();
  });
});

describe("state dir hygiene", () => {
  const dir = join(import.meta.dir, ".test-fixture-tmpreap");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("reaps temp files orphaned by a killed collector", () => {
    mkdirSync(dir, { recursive: true });
    const orphan = join(dir, ".prev-bg.json.3105095.269b5d36-3ca7-4aca-95d4-a627651b9a71.tmp");
    writeFileSync(orphan, "{}");
    const keep = join(dir, "prev-bg.json");
    writeFileSync(keep, "{}");
    // Fresh orphans are left alone (another collector may be mid-write).
    expect(reapStateTempFiles(dir, 10 * 60 * 1000)).toBe(0);
    expect(existsSync(orphan)).toBe(true);
    // Stale ones go.
    expect(reapStateTempFiles(dir, 0, Date.now() + 1000)).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(keep)).toBe(true);
  });
});

describe("machine parsers refuse garbage", () => {
  test("nvidia-smi rows need a name and sane numbers", () => {
    expect(parseGpuLine("NVIDIA RTX 4050 Laptop GPU, 12, 1024, 6144, 51")).toEqual({ name: "NVIDIA RTX 4050 Laptop GPU", util: 12, memUsed: 1073741824, memTotal: 6442450944, temp: 51 });
    expect(parseGpuLine(",,,,")).toBeNull();
    expect(parseGpuLine("x,y")).toBeNull();
    expect(parseGpuLine("GPU, NaN, 1, 2, 3")).toBeNull();
    expect(parseGpuLine("")).toBeNull();
  });
  test("df rows need numeric columns and an absolute mount", () => {
    expect(parseDfRows("Mounted on Size Used Avail\n/ 100 40 60\n/home 100 40 60\n/boot 10 3 7")).toEqual([
      { mount: "/", size: 100, used: 40, avail: 60, pct: 40 },
      { mount: "/boot", size: 10, used: 3, avail: 7, pct: 30 },
    ]);
    expect(parseDfRows("Mounted on Size Used Avail\n/ x y z\n/ 1 2")).toEqual([]);
    expect(parseDfRows("")).toEqual([]);
  });
  test("df mount paths may contain spaces and numeric path components", () => {
    const output = "Mounted on          1B-blocks         Used       Avail\n"
      + "/                       1000          400         600\n"
      + "/run/media/Example/Data Drive  2000    500        1500\n"
      + "/mnt/archive  2026       3000          600        2400\n";
    expect(parseDfRows(output)).toEqual([
      { mount: "/", size: 1000, used: 400, avail: 600, pct: 40 },
      { mount: "/run/media/Example/Data Drive", size: 2000, used: 500, avail: 1500, pct: 25 },
      { mount: "/mnt/archive  2026", size: 3000, used: 600, avail: 2400, pct: 20 },
    ]);
  });
  test("df distinguishes spaced mounts with a common prefix and still deduplicates pools", () => {
    expect(parseDfRows("Mounted on Size Used Avail\n"
      + "/mnt/data one 100 40 60\n/mnt/data two 200 60 140\n"
      + "/mnt/data one 100 40 60\n/home 100 40 60\n")).toEqual([
      { mount: "/mnt/data one", size: 100, used: 40, avail: 60, pct: 40 },
      { mount: "/mnt/data two", size: 200, used: 60, avail: 140, pct: 30 },
    ]);
  });
  test("df keeps the first valid row when the same full path is repeated with different numbers", () => {
    expect(parseDfRows("Mounted on Size Used Avail\n"
      + "/mnt/data 100 20 80\n/mnt/data 200 30 170\n")).toEqual([
      { mount: "/mnt/data", size: 100, used: 20, avail: 80, pct: 20 },
    ]);
  });
  test("df shows one row when two mounts report the same size and used", () => {
    expect(parseDfRows("Mounted on Size Used Avail\n"
      + "/ 100 40 60\n/home 100 40 60\n")).toEqual([
      { mount: "/", size: 100, used: 40, avail: 60, pct: 40 },
    ]);
  });
  test("df recovers a mount when an invalid row is followed by a valid row", () => {
    expect(parseDfRows("Mounted on Size Used Avail\n"
      + "/a 0 0 0\n/a 100 20 80\n")).toEqual([
      { mount: "/a", size: 100, used: 20, avail: 80, pct: 20 },
    ]);
  });
  test("df does not let a recovered mount replace an earlier mount with the same numbers", () => {
    expect(parseDfRows("Mounted on Size Used Avail\n"
      + "/b 100 20 80\n/a 0 0 0\n/a 100 20 80\n")).toEqual([
      { mount: "/b", size: 100, used: 20, avail: 80, pct: 20 },
    ]);
    // The recovered row is the earlier valid mount, so it keeps the pool slot.
    expect(parseDfRows("Mounted on Size Used Avail\n"
      + "/a 0 0 0\n/a 100 20 80\n/b 100 20 80\n")).toEqual([
      { mount: "/a", size: 100, used: 20, avail: 80, pct: 20 },
    ]);
  });
  test("a 10000-character whitespace df row is skipped in under 5 ms", () => {
    const suffix = "X 100 40 60";
    const huge = "/" + " ".repeat(10000 - 1 - suffix.length) + suffix;
    const bounded = "/" + " ".repeat(4096 - 1 - suffix.length) + suffix;
    expect(huge.length).toBe(10000);
    expect(bounded.length).toBe(4096);
    const header = "Mounted on Size Used Avail\n";
    const shown = { mount: "/" + " ".repeat(127), size: 100, used: 40, avail: 60, pct: 40 };
    parseDfRows(header + huge);
    const start = performance.now();
    const oversized = parseDfRows(header + huge);
    const withinCap = parseDfRows(header + bounded);
    expect(performance.now() - start).toBeLessThan(5);
    expect(withinCap).toEqual([shown]);
    expect(oversized).toEqual([]);
  });
  test("df text in the live column layout matches the rows the previous parser accepted", () => {
    // Synthetic `df -B1 --output=target,size,used,avail` text with round sizes.
    // Rows with the same size and used as an earlier mount are absent from the
    // expected rows: pool suppression. Both parsers return the same rows here.
    const output = [
      "Mounted on                             1B-blocks          Used         Avail",
      "/dev                                  8000000000             0    8000000000",
      "/run                                  8000000000       8000000    7992000000",
      "/                                  1000000000000  500000000000  500000000000",
      "/dev/shm                              8000000000      80000000    7920000000",
      "/run/credentials/example-a.service       1000000             0       1000000",
      "/run/credentials/example-b.service       1000000          4000        996000",
      "/tmp                                  8000000000     200000000    7800000000",
      "/var/log                           1000000000000  500000000000  500000000000",
      "/home                              1000000000000  500000000000  500000000000",
      "/boot                                 2000000000    1000000000    1000000000",
      "/run/user/1000                        4000000000     100000000    3900000000",
      "/home/user/Cloud Drive             2000000000000 1500000000000  500000000000",
    ].join("\n");
    expect(parseDfRows(output)).toEqual([
      { mount: "/dev", size: 8000000000, used: 0, avail: 8000000000, pct: 0 },
      { mount: "/run", size: 8000000000, used: 8000000, avail: 7992000000, pct: 0.1 },
      { mount: "/", size: 1000000000000, used: 500000000000, avail: 500000000000, pct: 50 },
      { mount: "/dev/shm", size: 8000000000, used: 80000000, avail: 7920000000, pct: 1 },
      { mount: "/run/credentials/example-a.service", size: 1000000, used: 0, avail: 1000000, pct: 0 },
      { mount: "/run/credentials/example-b.service", size: 1000000, used: 4000, avail: 996000, pct: 0.4 },
      { mount: "/tmp", size: 8000000000, used: 200000000, avail: 7800000000, pct: 2.5 },
      { mount: "/boot", size: 2000000000, used: 1000000000, avail: 1000000000, pct: 50 },
      { mount: "/run/user/1000", size: 4000000000, used: 100000000, avail: 3900000000, pct: 2.5 },
      { mount: "/home/user/Cloud Drive", size: 2000000000000, used: 1500000000000, avail: 500000000000, pct: 75 },
    ]);
  });
  test("observational git argv pins fsmonitor, hooks, and credential helper", () => {
    const cmd = observationalGitCommand("/tmp/repo", ["status", "--porcelain=v2", "--branch"]);
    expect(cmd[0]).toBe("git");
    expect(cmd[1]).toBe("-C");
    expect(cmd[2]).toBe("/tmp/repo");
    expect(cmd).toContain("core.fsmonitor=false");
    expect(cmd).toContain("core.hooksPath=/dev/null");
    expect(cmd).toContain("diff.external=");
    expect(cmd).toContain("credential.helper=");
    const env = observationalGitEnv({ PATH: "/usr/bin", HOME: "/home/tester", GIT_CONFIG_GLOBAL: "/tmp/hostile" });
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_SYSTEM).toBe("/dev/null");
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("observational git status does not run a repository fsmonitor helper", () => {
    const dir = mkdtempSync(join(tmpdir(), "infomarchy-git-observe-"));
    const hook = join(dir, "fsmonitor");
    const marker = join(dir, "hook-ran");
    writeFileSync(hook, `#!/bin/sh\nprintf executed > "${marker}"\nprintf "token\\0"\n`, { mode: 0o700 });
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };
    const git = (args: string[], env = gitEnv) => Bun.spawnSync(["git", "-C", dir, ...args], { env, stdout: "pipe", stderr: "pipe" });
    expect(git(["init", "-q"]).exitCode).toBe(0);
    expect(git(["config", "core.fsmonitor", hook]).exitCode).toBe(0);
    git(["-c", "core.quotePath=off", "status", "--porcelain=v2", "--branch"]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const observed = Bun.spawnSync(observationalGitCommand(dir, ["status", "--porcelain=v2", "--branch"]), {
      env: observationalGitEnv(gitEnv), stdout: "pipe", stderr: "pipe",
    });
    expect(observed.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("default-route interface names are shape-checked before sysfs reads", () => {
    expect(validNetDevice("wlan0")).toBe("wlan0");
    expect(validNetDevice("enp7s0")).toBe("enp7s0");
    expect(validNetDevice("br-lan")).toBe("br-lan");
    expect(validNetDevice("../etc")).toBe("");
    expect(validNetDevice("-c")).toBe("");
    expect(validNetDevice("a".repeat(16))).toBe("");
  });
});

describe("second-reviewer findings (2026-09-04)", () => {
  test("parsed JSON cannot smuggle coercion traps", () => {
    const value = parseJsonBounded('{"name":{"toString":0,"valueOf":0},"list":[{"cwd":{"toString":0}}],"ok":"x"}');
    expect(() => String(value.name)).not.toThrow();
    expect(() => String(value.list[0].cwd)).not.toThrow();
    expect(value.ok).toBe("x");
  });

  test("timestamps in the future or before 2000 are rejected everywhere", () => {
    const stamp = Date.UTC(2026, 8, 4);
    expect(plausibleTimestamp(stamp - 1000, stamp)).toBe(true);
    expect(plausibleTimestamp(stamp + 30_000, stamp)).toBe(true);
    expect(plausibleTimestamp(stamp + 3_600_000, stamp)).toBe(false);
    expect(plausibleTimestamp(Date.UTC(2099, 0, 1), stamp)).toBe(false);
    expect(plausibleTimestamp(0, stamp)).toBe(false);
    expect(plausibleTimestamp("nope", stamp)).toBe(false);
  });

  test("usage caches are normalized to displayed fields with hard bounds", () => {
    const big: Record<string, any> = {};
    for (let i = 0; i < 5000; i++) big["model-" + i] = { input: i, output: i, nested: { deeper: { deepest: i } } };
    const usage = normalizeUsage({
      name: "Codex", limits: [null, "junk", { label: "WEEKLY", percent: "0.5", resetsAt: "2026-09-10T00:00:00Z" }],
      modelUsage: big, recentDays: Array.from({ length: 400 }, (_, i) => ({ day: i, prompts: i })), todayPrompts: "12",
    }, Date.UTC(2026, 8, 4));
    expect(usage.limits.length).toBe(1);
    expect(usage.limits[0].percent).toBe(0.5);
    expect(usage.limits[0].forecast).toBeGreaterThan(0.5);
    expect(Object.keys(usage.modelUsage).length).toBe(32);
    expect(usage.recentDays.length).toBe(31);
    expect(usage.todayPrompts).toBe(12);
    expect(normalizeUsageLimit(null)).toBeNull();
  });

  test("a snapshot larger than 128 KiB reaches the consumer intact", async () => {
    // Bun's process.stdout.write is async; exiting right after it truncated
    // pipes at exactly 131072 bytes. Build a history big enough to cross that.
    const home = join(import.meta.dir, ".test-fixture-bigsnap");
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    const lines: string[] = [];
    const base = Date.now() - 60_000;
    for (let i = 0; i < 1100; i++) lines.push(JSON.stringify({ timestamp: base - i * 1000, display: "prompt " + i + " " + "words ".repeat(40), project: "/proj/" + (i % 7), sessionId: "aaaaaaaa-bbbb-cccc-dddd-" + String(100000000000 + i) }));
    writeFileSync(join(home, ".claude", "history.jsonl"), lines.join("\n") + "\n");
    try {
      const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts"), "--id", "bigsnap"], {
        stdout: "pipe", stderr: "ignore",
        env: { HOME: home, USER: "tester", XDG_STATE_HOME: join(home, "state"), PATH: process.env.PATH || "", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1", OLLAMA_HOST: "http://127.0.0.1:9" },
      });
      const output = await new Response(proc.stdout).text();
      await proc.exited;
      expect(output.length).toBeGreaterThan(131072);
      const frames = output.trim().split("\n").map(line => JSON.parse(line));
      const end = frames[frames.length - 1];
      expect(end.type).toBe("end");
      const data = frames.filter(f => f.type === "chunk").map(f => f.data).join("");
      expect(data.length).toBe(end.chars);
      expect(JSON.parse(data).ai.recent.length).toBe(1000);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("prompt text never leaves the machine by default", () => {
  test("only loopback Ollama hosts qualify for automatic topic refinement", () => {
    expect(ollamaHostIsLocal(undefined)).toBe(true);
    expect(ollamaHostIsLocal("http://127.0.0.1:11434")).toBe(true);
    expect(ollamaHostIsLocal("localhost:11434")).toBe(true);
    expect(ollamaHostIsLocal("http://[::1]:11434")).toBe(true);
    expect(ollamaHostIsLocal("http://100.68.193.41:11434")).toBe(false);
    expect(ollamaHostIsLocal("http://0.0.0.0:11434")).toBe(false);
    expect(ollamaHostIsLocal("https://shared.example")).toBe(false);
    expect(ollamaHostIsLocal("not a url at all ::")).toBe(false);
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://100.68.193.41:11434" } as any)).toBe(false);
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://100.68.193.41:11434", INFOMARCHY_ALLOW_REMOTE_OLLAMA: "1" } as any)).toBe(true);
  });

  test("INFOMARCHY_SKIP_REFINEMENT overrides loopback eligibility and the remote opt-in", () => {
    // A forward is indistinguishable from a local socket by address, so the
    // switch has to win over both the loopback test and the explicit opt-in.
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://127.0.0.1:11434" } as any)).toBe(true);
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://127.0.0.1:11434", INFOMARCHY_SKIP_REFINEMENT: "1" } as any)).toBe(false);
    expect(topicRefinementAllowed({ INFOMARCHY_SKIP_REFINEMENT: "1" } as any)).toBe(false);
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://100.68.193.41:11434", INFOMARCHY_ALLOW_REMOTE_OLLAMA: "1", INFOMARCHY_SKIP_REFINEMENT: "1" } as any)).toBe(false);
    // Only the exact value opts out; anything else leaves behaviour unchanged.
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://127.0.0.1:11434", INFOMARCHY_SKIP_REFINEMENT: "0" } as any)).toBe(true);
    expect(topicRefinementAllowed({ OLLAMA_HOST: "http://127.0.0.1:11434", INFOMARCHY_SKIP_REFINEMENT: "true" } as any)).toBe(true);
  });


  test("redaction covers env assignments, URLs, PEM, JWT and cloud keys", () => {
    expect(safePrompt("AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")).toBe("AWS_SECRET_ACCESS_KEY=[redacted]");
    // Only the credential inside an authenticated URL is masked; the rest stays readable.
    expect(safePrompt("DATABASE_URL=postgres://admin:hunter2@example/db")).toBe("DATABASE_URL=postgres://admin:[redacted]@example/db");
    expect(safePrompt("connect to postgres://admin:hunter2@example/db please")).toBe("connect to postgres://admin:[redacted]@example/db please");
    expect(safePrompt("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----")).toBe("[redacted private key]");
    expect(safePrompt("header eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c")).toBe("header eyJ[redacted]");
    expect(safePrompt("key AKIAIOSFODNN7EXAMPLE used")).toBe("key AKIA[redacted] used");
    // Ordinary text with the same words is left alone.
    expect(safePrompt("rotate the api key in the secret manager")).toBe("rotate the api key in the secret manager");
    expect(safePrompt("github_pat_" + "A".repeat(20))).toBe("github_pat_[redacted]");
    expect(safePrompt("xai-" + "B".repeat(20))).toBe("xai-[redacted]");
    expect(safePrompt("glpat-" + "C".repeat(20))).toBe("glpat-[redacted]");
    expect(safePrompt("hf_" + "D".repeat(20))).toBe("hf_[redacted]");
    expect(safePrompt("sk_live_" + "E".repeat(20))).toBe("sk_live_[redacted]");
    expect(safePrompt("npm_" + "F".repeat(20))).toBe("npm_[redacted]");
  });
});

describe("third-pass findings (Astra, 2026-09-05)", () => {
  test("a deeply nested value smuggled into a passthrough field cannot blank the desk", () => {
    let pid: any = 1;
    for (let i = 0; i < 22; i++) pid = { x: pid };
    // Passes the input budget on its own, used to exceed depth once nested in the snapshot.
    expect(() => frameSnapshot({ ai: { providers: { grok: { active: [{ pid, cwd: "/tmp" }] } } } })).not.toThrow();
  });

  test("explicitly labeled credentials are redacted whatever their length", () => {
    expect(safePrompt("token: example_plain_secret_123")).toBe("token: [redacted]");
    expect(safePrompt("password: hunter2")).toBe("password: [redacted]");
    expect(safePrompt("the token bucket algorithm")).toBe("the token bucket algorithm");
  });

  test("quoted credentials stay hidden with escaped quotes or clipped input", () => {
    const text = JSON.stringify({ password: 'left" right', apiKey: "sample", Authorization: "Bearer example", ok: true });
    expect(safePrompt(text)).toBe('{"password":[redacted],"apiKey":[redacted],"Authorization":[redacted],"ok":true}');
    expect(safePrompt("DB_PASSWORD=ab next")).toBe("DB_PASSWORD=[redacted] next");
    expect(safePrompt("password: \"unfinished value")).toBe("password: [redacted]");
    expect(safePrompt("--token 'unfinished value")).toBe("--token [redacted]");
    expect(safePrompt("token issue reported")).toBe("token issue reported");
  });

  test("only the executable identifies an agent unless it is an interpreter", () => {
    expect(providerOf(["cat", "/tmp/claude"])).toBeNull();
    expect(providerOf(["vim", "/home/x/notes/codex"])).toBeNull();
    expect(providerOf(["/usr/bin/claude", "--resume", "x"])).toBe("claude");
    expect(providerOf(["node", "/opt/claude.js"])).toBe("claude");
    expect(providerOf(["bun", "run", "/x/codex"])).toBe("codex");
  });

  test("history inference never hands out an id another live agent owns", () => {
    const sessions = [
      { provider: "codex", cwd: "~/p", startedAt: 1000, sessionIds: ["aaaaaaaa-bbbb-cccc-dddd-000000000001"], session: "aaaaaaaa-bbbb-cccc-dddd-000000000001" },
      { provider: "codex", cwd: "~/p", startedAt: 1000, sessionIds: [], session: "" },
    ];
    const recentRows = [{ provider: "codex", project: "~/p", session: "aaaaaaaa-bbbb-cccc-dddd-000000000001", ts: 2000, text: "x" }];
    inferSessionIdsFromRecent(sessions, recentRows);
    expect(sessions[1].sessionIds).toEqual([]);
  });
});

describe("firm subprocess deadlines", () => {
  test("a tool that ignores SIGTERM is SIGKILLed within the grace period and reaped", async () => {
    const proc = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
    await Bun.sleep(300); // let the child install its handler, as a real long-running tool has
    const started = performance.now();
    await terminate(proc, 200);
    expect(proc.signalCode).toBe("SIGKILL");
    expect(performance.now() - started).toBeLessThan(2000);
  });
  test("a tool that honours SIGTERM is not SIGKILLed", async () => {
    const proc = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    await terminate(proc, 500);
    expect(proc.signalCode).toBe("SIGTERM");
  });
});

describe("API value estimate and daily token series", () => {
  test("the bundled price table loads and resolves plain or provider-prefixed model ids", () => {
    const table = loadPricing();
    expect(Object.keys(table).length).toBeGreaterThan(100);
    expect(rateForModel("claude-opus-5", table)).toBeTruthy();
    expect(rateForModel("gpt-6-astra", table)).toBeTruthy();
    expect(rateForModel("codex-auto-review", table)).toBeNull();
    expect(rateForModel("", table)).toBeNull();
  });

  test("estimates dollars from per-token rates and refuses partially priced usage", () => {
    const rate = { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002, cache_read_input_token_cost: 0.0000001, cache_creation_input_token_cost: 0.00000125 };
    const usage = { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadInputTokens: 10_000_000, cacheCreationInputTokens: 0 };
    expect(estimateValue(usage, rate)).toBeCloseTo(1 + 1 + 1, 6);
    // Used a cache field the table does not price → unpriced, not underpriced.
    expect(estimateValue(usage, { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 })).toBeNull();
    expect(estimateValue(usage, null)).toBeNull();
  });

  test("valueSummary separates priced from unpriced models and sums totals", () => {
    const table = { "m-priced": { input_cost_per_token: 0.00001, output_cost_per_token: 0.00005, cache_read_input_token_cost: 0.000001, cache_creation_input_token_cost: 0.0000125 } };
    const summary = valueSummary({
      "m-priced": { inputTokens: 100_000, outputTokens: 10_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      "m-mystery": { inputTokens: 50_000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    }, table as any);
    expect(summary.value).toBeCloseTo(1 + 0.5, 6);
    expect(summary.pricedTokens).toBe(110_000);
    expect(summary.totalTokens).toBe(160_000);
    expect(summary.unpriced).toEqual(["m-mystery"]);
    expect(valueSummary({ "m-mystery": { inputTokens: 5 } }, table as any).value).toBeNull();
  });

  test("recentDays align onto the dashboard's seven local days with gaps as zero", () => {
    const stamp = new Date(2026, 8, 5, 12).getTime();
    const keys = [6, 5, 4, 3, 2, 1, 0].map(back => localDayKey(stamp - back * 86_400_000));
    expect(keys[6]).toBe("2026-09-05");
    const series = alignDailyTokens([{ date: "2026-09-05", messageCount: 80_146_806 }, { date: "2026-09-03", messageCount: 12 }, { date: "garbage", messageCount: 1 }, null], keys);
    expect(series).toEqual([0, 0, 0, 0, 12, 0, 80_146_806]);
  });
});

describe("today's value at the blended lifetime rate", () => {
  test("uses each model's own lifetime $/token; skips unpriced or unknown models", () => {
    const table = { m: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00001, cache_read_input_token_cost: 0.00001, cache_creation_input_token_cost: 0.00001 } };
    const lifetime = { m: { inputTokens: 500_000, outputTokens: 500_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }; // $10 over 1M tokens → $10/M
    expect(todayValueEstimate({ m: 200_000, mystery: 999 }, lifetime, table as any)).toBeCloseTo(2, 6);
    expect(todayValueEstimate({ mystery: 999 }, lifetime, table as any)).toBeNull();
    expect(todayValueEstimate({ m: "junk" }, lifetime, table as any)).toBeNull();
  });
});

describe("Herdr-hosted agents get their client's window", () => {
  test("a Herdr host with a window is attached, however that window was found", () => {
    // Live data, 2026-09-08: all 19 Herdr sessions on this box shared one
    // window (Herdr draws every workspace inside it), so every agent resolved
    // it through its own ancestry, the client-window lookup never ran, and
    // every host reported attached=undefined while its pane was reachable.
    // The card then refused to jump and left Herdr on whatever was showing.
    const source = readFileSync(join(import.meta.dir, "collector.ts"), "utf8");
    const block = source.match(/const herdrHost = hosts\.find[\s\S]*?\n    \}/)?.[0];
    expect(block).toBeTruthy();
    expect(block).toContain("herdrHost.attached = !!w;");
    // The old form set it only inside the no-window branch.
    expect(block).not.toContain("{ w = clientWindow; herdrHost.attached = true; }");
  });

  test("only the herdr CLIENT process counts, never the server or utility invocations", () => {
    const commands = new Map<number, string[]>([
      [10, ["/usr/bin/herdr", "server"]],
      [11, ["herdr"]],
      [12, ["/usr/bin/herdr", "--session", "work"]],
      [13, ["herdr", "api", "snapshot"]],
      [14, ["kitty"]],
    ]);
    expect(herdrClientPids(commands)).toEqual([11, 12]);
  });

  test("the session socket from the agent's environment is validated", () => {
    expect(herdrSocketFromEnvironment("HERDR_ENV=1\0HERDR_SOCKET_PATH=/home/u/.config/herdr/herdr.sock\0")).toBe("/home/u/.config/herdr/herdr.sock");
    expect(herdrSocketFromEnvironment("HERDR_SOCKET_PATH=relative.sock\0")).toBe("");
    expect(herdrSocketFromEnvironment("HERDR_SOCKET_PATH=/tmp/x.sock;rm -rf\0")).toBe("");
    expect(herdrSocketFromEnvironment("")).toBe("");
  });

  test("only the client attached to the same socket is used, never a fallback window", () => {
    const a = { address: "0xa" }, b = { address: "0xb" };
    const clients = [
      { pid: 1, socket: "/s/one.sock", window: a },
      { pid: 2, socket: "/s/two.sock", window: b },
      { pid: 3, socket: "/s/three.sock", window: null },
    ];
    expect(herdrWindowFor({ kind: "herdr", label: "", socket: "/s/two.sock" }, clients)).toBe(b);
    expect(herdrWindowFor({ kind: "herdr", label: "", socket: "/s/nine.sock" }, clients)).toBeNull();
    expect(herdrWindowFor({ kind: "herdr", label: "" }, clients)).toBeNull();
    expect(herdrWindowFor({ kind: "herdr", label: "" }, [clients[2]])).toBeNull();
  });
});

describe("Boomux-hosted agents (best effort)", () => {
  test("a boomux client is identified by the shell id in its environment or argv, never the daemon", () => {
    expect(boomuxClientShellId(["/home/u/.local/bin/boomux", "daemon", "run"], "BOOMUX_SHELL_ID=abcdef12-3456\0")).toBe("");
    expect(boomuxClientShellId(["boomux", "attach", "shell-0123456789"], "")).toBe("shell-0123456789");
    // The real 1.9.7 terminal-side argv.
    expect(boomuxClientShellId(["/home/u/.local/bin/boomux", "__attach", "8fbfe2fa-742b-4568-b91b-c5ac16497246", "--restart-exited"], "")).toBe("8fbfe2fa-742b-4568-b91b-c5ac16497246");
    expect(boomuxClientShellId(["boomux", "open", "sh-1"], "")).toBe("");
    expect(boomuxClientShellId(["boomux"], "BOOMUX_SHELL_ID=0f9c1d2e-aaaa-bbbb-cccc-000000000001\0")).toBe("0f9c1d2e-aaaa-bbbb-cccc-000000000001");
    expect(boomuxClientShellId(["kitty"], "BOOMUX_SHELL_ID=0f9c1d2e-aaaa-bbbb-cccc-000000000001\0")).toBe("");
  });

  test("window comes from the matching client, else a uniquely titled terminal, else nothing", () => {
    const win = { address: "0x1", title: "reviewer" }, other = { address: "0x2", title: "boomux · reviewer" };
    const host = { kind: "boomux" as const, label: "", shellId: "0f9c1d2e-aaaa-bbbb-cccc-000000000001", shell: "reviewer" };
    expect(boomuxWindowFor(host, [{ pid: 1, shellId: host.shellId, window: win }], [])).toBe(win);
    // Real 1.9.7 title shape: exact shell id after the node id, before " | ".
    const real = { address: "0x9", title: "boomux:shell:0a051598-223e-433a-83d2-fd836e36461b:" + host.shellId + " | infomarchy-test - reviewer" };
    expect(boomuxWindowFor(host, [], [real, { address: "0x8", title: "boomux:shell:0a051598-223e-433a-83d2-fd836e36461b:other-shell-id-0001 | ws - reviewer" }])).toBe(real);
    expect(boomuxWindowFor(host, [], [other, { address: "0x3", title: "vim notes" }])).toBe(other);
    // Ambiguous titles are not guessed.
    expect(boomuxWindowFor(host, [], [other, { address: "0x4", title: "reviewer - kitty" }])).toBeNull();
    expect(boomuxWindowFor({ kind: "boomux", label: "", shell: "ab" }, [], [other])).toBeNull();
    expect(boomuxWindowFor(host, [], [])).toBeNull();
  });
});

describe("background daemon sessions are labelled, not hidden or duplicated", () => {
  test("the bg-pty-host process title is recognised in both argv shapes", () => {
    expect(backgroundDaemonKind(["claude bg-pty-host", "--bg-pty-host", "/tmp/cc-daemon-1000/x/pty/y.sock"])).toBe("claude");
    expect(backgroundDaemonKind(["/usr/bin/claude", "bg-pty-host"])).toBe("claude");
    expect(backgroundDaemonKind(["/usr/bin/claude", "--resume", "x"])).toBe("");
    expect(backgroundDaemonKind(["kitty"])).toBe("");
  });
});

describe("Claude's own session registry", () => {
  test("the daemon supervisor is not a session", () => {
    expect(providerOf(["/home/u/.local/share/mise/installs/claude/2.1.259/claude", "daemon", "run", "--origin", "transient"])).toBeNull();
    expect(providerOf(["claude", "--resume", "abc"])).toBe("claude");
  });

  test("parses `claude agents --json` into a pid map with clean ids and kinds", () => {
    const map = parseClaudeAgents(JSON.stringify([
      { pid: 2149500, id: "2f866b35", cwd: "/home/u/p", kind: "background", sessionId: "2f866b35-c6d5-4204-a546-7d13608ae3ce", name: "Mark all read button", status: "idle", state: "blocked" },
      { pid: 305287, cwd: "/home/u/q", kind: "interactive", sessionId: "0e60976f-fc28-4e82-819a-b61afe11b56d", name: "blip-40", status: "busy" },
      { pid: "junk" }, null, { pid: 7, sessionId: { toString: 0 } },
    ]));
    expect(map.size).toBe(3);
    expect(map.get(2149500)?.kind).toBe("background");
    expect(map.get(2149500)?.sessionId).toBe("2f866b35-c6d5-4204-a546-7d13608ae3ce");
    expect(map.get(2149500)?.jobId).toBe("2f866b35");
    expect(map.get(305287)?.jobId).toBe("0e60976f-fc28-4e82-819a-b61afe11b56d");
    expect(map.get(305287)?.status).toBe("busy");
    expect(map.get(7)?.sessionId).toBe("");
    expect(parseClaudeAgents("not json").size).toBe(0);
  });
});

describe("an app that launches its own GUI is still clickable", () => {
  test("a window below the agent counts only when it answers to the provider's name", () => {
    // Hermes is a launcher that spawns an Electron app, so the window is a
    // DESCENDANT, not an ancestor, and the card had none at all.
    expect(windowMatchesProvider({ class: "Hermes" }, "hermes")).toBe(true);
    expect(windowMatchesProvider({ class: "hermes-desktop" }, "hermes")).toBe(true);
    expect(windowMatchesProvider({ class: "grok-bot" }, "grok-bot")).toBe(true);

    // The reason the search is gated at all: an agent that opened a browser
    // must not have its card hijacked by the browser.
    expect(windowMatchesProvider({ class: "brave-browser" }, "claude")).toBe(false);
    expect(windowMatchesProvider({ class: "foot" }, "claude")).toBe(false);
    // A class that merely contains the name is not the app.
    expect(windowMatchesProvider({ class: "not-hermes" }, "hermes")).toBe(false);
    expect(windowMatchesProvider({ class: "" }, "hermes")).toBe(false);
    expect(windowMatchesProvider(null, "hermes")).toBe(false);
    expect(windowMatchesProvider({ class: "Hermes" }, "")).toBe(false);
  });

  test("the live Hermes session is read from the lease, which names the backend pid", () => {
    // The card is built from the launcher; the lease records the backend.
    const byPid = hermesSessionByPid({
      entries: [
        { pid: 1046613, session_id: "20260908_204340_1c9196", surface: "desktop" },
        { pid: 4242, session_id: "20260908_210000_aaaaaa", surface: "cli" },
        { pid: 0, session_id: "20260908_210000_bbbbbb" },
        { pid: 99, session_id: "no" },
        null,
      ],
    });
    expect(byPid.get(1046613)).toBe("20260908_204340_1c9196");
    expect(byPid.get(4242)).toBe("20260908_210000_aaaaaa");
    // A bad pid or an id too short to be a session id contributes nothing.
    expect(byPid.size).toBe(2);
    expect(hermesSessionByPid(null).size).toBe(0);
    expect(hermesSessionByPid({ entries: "nope" }).size).toBe(0);
  });

  test("a gateway chat's route-shaped session id is read from its lease", () => {
    const route = "agent:main:local:dm:local-" + "4d73f964".repeat(8);
    const raw = { entries: [{ pid: 704, session_id: route, surface: "gateway:local" }] };
    expect(hermesSessionId(route)).toBe(route);
    expect(hermesSessionByPid(raw).get(704)).toBe(route);
    // Still bounded: no spaces, no path characters, no unbounded length.
    expect(hermesSessionId("agent:main local")).toBe("");
    expect(hermesSessionId("agent:../../etc")).toBe("");
    expect(hermesSessionId("a".repeat(257))).toBe("");
  });

  test("a gateway lease marks its pid busy; cli and desktop leases do not", () => {
    const turns = hermesTurnPids({
      entries: [
        { pid: 704, session_id: "agent:main:local:dm:local-abcdef12", surface: "gateway:local" },
        { pid: 705, session_id: "agent:main:telegram:dm:12345678", surface: "gateway:telegram" },
        { pid: 4242, session_id: "20260908_210000_aaaaaa", surface: "cli" },
        { pid: 1046613, session_id: "20260908_204340_1c9196", surface: "desktop" },
        { pid: 0, session_id: "agent:main:local:dm:local-abcdef12", surface: "gateway:local" },
        { pid: 706, session_id: "no", surface: "gateway:local" },
      ],
    });
    expect([...turns].sort()).toEqual([704, 705]);
    expect(hermesTurnPids(null).size).toBe(0);
  });

  test("open gateway chats keep the gateway on the desk between turns", () => {
    const stamp = 1_794_250_000_000;
    const key = "agent:main:local:dm:local-abcdef12";
    const chats = hermesOpenGatewayChats([
      { id: "local-older0000", session_key: key, last_activity_at: (stamp - 3 * 3600_000) / 1000 },
      { id: "local-newer0000", session_key: key, last_activity_at: (stamp - 60_000) / 1000 },
      { id: "local-stale0000", session_key: key, last_activity_at: (stamp - HERMES_CHAT_WINDOW_MS - 1000) / 1000 },
      { id: "20261006_143207_9d4d55", session_key: null, last_activity_at: stamp / 1000 },
      { id: "no", session_key: key, last_activity_at: stamp / 1000 },
      null,
    ], stamp);
    // Newest first; a day-old chat, a non-gateway row, and a bad id add nothing.
    expect(chats).toEqual(["local-newer0000", "local-older0000"]);
    expect(hermesOpenGatewayChats(null, stamp)).toEqual([]);
  });

  test("a Hermes card without a topic takes its last prompt time from state.db", () => {
    const last = new Map([["20261006_143207_9d4d55", 1_794_250_000_000], ["20261109_111852_2b5006", 1_794_240_000_000]]);
    const sessions = attachHermesPromptTimes([
      { provider: "hermes", sessionIds: ["20261006_143207_9d4d55"], topicAt: 0 },
      { provider: "hermes", sessionIds: ["20261109_111852_2b5006"], topicAt: 1_794_249_000_000 },
      { provider: "hermes", sessionIds: ["unknown_session_id"], topicAt: 0 },
      { provider: "claude", sessionIds: ["20261006_143207_9d4d55"], topicAt: 0 },
    ], last);
    expect(sessions[0].topicAt).toBe(1_794_250_000_000);
    // A topic from Recent Tasks wins; unknown ids and other providers are left alone.
    expect(sessions[1].topicAt).toBe(1_794_249_000_000);
    expect(sessions[2].topicAt).toBe(0);
    expect(sessions[3].topicAt).toBe(0);
  });
});

describe("the per-model breakdown learns new models on its own", () => {
  test("a model nobody has heard of yet needs no code change", () => {
    // The whole point: this must not know the name of any model.
    const models = usageModelBreakdown({
      todayTokensByModel: { "some-model-9": 300, "gpt-7-unreleased": 700 },
      modelUsage: { "some-model-9": { inputTokens: 1000 }, "gpt-7-unreleased": { outputTokens: 3000 } },
    });
    expect(models.map(m => m.id)).toEqual(["gpt-7-unreleased", "some-model-9"]);
    expect(models[0].share).toBeCloseTo(0.7, 5);
    expect(models[1].share).toBeCloseTo(0.3, 5);
  });

  test("share falls back to lifetime so a quiet morning still shows the mix", () => {
    const models = usageModelBreakdown({ modelUsage: { a: { inputTokens: 750 }, b: { inputTokens: 250 } } });
    expect(models.map(m => [m.id, Math.round(m.share * 100)])).toEqual([["a", 75], ["b", 25]]);
  });

  test("every token field counts toward a model's weight", () => {
    const [only] = usageModelBreakdown({ modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 4, cacheCreationInputTokens: 8 } } });
    expect(only.lifetimeTokens).toBe(15);
  });

  test("a provider with sessions but no tokens is still broken down", () => {
    // Grok: no token counts anywhere, so sessions are the only weight there is.
    const models = usageModelBreakdown({ modelSessions: { "grok-4.6": 18, "grok-4-fast": 2 } });
    expect(models.map(m => [m.id, m.sessions])).toEqual([["grok-4.6", 18], ["grok-4-fast", 2]]);
    expect(models.every(m => m.todayTokens === 0 && m.share === 0)).toBe(true);
  });

  test("junk in the usage cache cannot produce a row or a runaway list", () => {
    expect(usageModelBreakdown({})).toEqual([]);
    expect(usageModelBreakdown({ modelUsage: "nope", todayTokensByModel: [1, 2] })).toEqual([]);
    const many: Record<string, number> = {};
    for (let i = 0; i < 200; i++) many["m" + i] = i;
    expect(usageModelBreakdown({ todayTokensByModel: many }).length).toBe(8);
    const [negative] = usageModelBreakdown({ modelUsage: { m: { inputTokens: -5, outputTokens: 10 } } });
    expect(negative.lifetimeTokens).toBe(10);
  });
});

describe("Grok reaches USAGE & LIMITS without inventing limits", () => {
  const root = join(testRoot, "grok-usage");

  test("sessions and models come from the session directories", () => {
    const group = join(root, "sessions", "%2Fhome%2Fpi");
    const today = new Date().toISOString();
    const old = new Date(Date.now() - 40 * 86400_000).toISOString();
    for (const [id, active, model] of [
      ["0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001", today, "grok-4.6"],
      ["0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002", today, "grok-4.6"],
      ["0199aaaa-bbbb-7ccc-8ddd-eeeeffff0003", old, "grok-4-fast"],
    ] as const) {
      mkdirSync(join(group, id), { recursive: true });
      writeFileSync(join(group, id, "summary.json"), JSON.stringify({ info: { id }, last_active_at: active, current_model_id: model }));
    }
    // Not a session directory, and must not be counted as one.
    writeFileSync(join(root, "sessions", "session_search.sqlite"), "x");

    const usage = grokSessionUsage(root);
    expect(usage.sessions).toBe(3);
    expect(usage.todaySessions).toBe(2);
    expect(usage.models.sort()).toEqual(["grok-4-fast", "grok-4.6"]);
  });

  test("absent token data is not reported as zero tokens", () => {
    // Grok publishes no token totals, so "0 tok" would be a measurement it
    // never made. Claude and Codex, which do publish, must be unaffected.
    expect(normalizeUsage({ name: "Grok", todayPrompts: 18, limits: [] }).hasTokenData).toBe(false);
    expect(normalizeUsage({ name: "Codex", todayTotalTokens: 3284541 }).hasTokenData).toBe(true);
    expect(normalizeUsage({ name: "Claude", modelUsage: { "claude-opus-5": { inputTokens: 10 } } }).hasTokenData).toBe(true);
    expect(normalizeUsage({ name: "X", recentDays: [{ totalTokens: 5 }] }).hasTokenData).toBe(true);
  });

  test("no limit windows are fabricated, and the reason is carried to the card", () => {
    const usage = normalizeUsage({
      name: "Grok", ready: true, todayPrompts: 18, totalPrompts: 56, todaySessions: 5, totalSessions: 18,
      limits: [], usageStatusText: "credits, not rate-limit windows",
    });
    expect(usage.limits).toEqual([]);
    expect(usage.usageStatusText).toBe("credits, not rate-limit windows");
    expect(usage.todayPrompts).toBe(18);
    expect(usage.totalSessions).toBe(18);
    // Nothing priced, so no money is guessed at either.
    expect(usage.value.lifetime).toBeNull();
    expect(usage.value.today).toBeNull();
  });
});

describe("Grok Bot roster becomes the card the app cannot draw", () => {
  test("base32 slice names round-trip and reject non-base32 files", () => {
    expect(decodeBase32(encodeBase32("sand.client.slice.client-meta.account-slot")))
      .toBe("sand.client.slice.client-meta.account-slot");
    expect(decodeBase32("not base32!")).toBe("");
    expect(decodeBase32("")).toBe("");
    expect(decodeBase32("a".repeat(600))).toBe("");
  });

  test("a markdown reply collapses to one plain line", () => {
    expect(grokBotLine("## Done\n\n- enabled `docker.service`\n- **verified** it")).toBe("Done - enabled docker.service - verified it");
    expect(grokBotLine("before ```js\nconst secret = 1\n``` after")).toBe("before after");
    expect(grokBotLine("I sent eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij upstream")).toBe("I sent eyJ[redacted] upstream");
    expect(grokBotLine("x".repeat(400)).length).toBe(140);
    const ghp = "ghp_" + "A".repeat(36);
    const ntn = "ntn_" + "B".repeat(36);
    expect(grokBotLine("paste " + ghp)).toContain("[redacted]");
    expect(grokBotLine("paste " + ghp)).not.toContain("A".repeat(12));
    expect(grokBotLine("**" + ntn + "**")).toContain("[redacted]");
    expect(grokBotLine("**" + ntn + "**")).not.toContain("B".repeat(12));
  });

  test("a row without a name is not a bot", () => {
    expect(grokBotRow({ id: "a", name: "" })).toBeNull();
    expect(grokBotRow(null)).toBeNull();
    // hasUnread without a count still means one thing to read.
    expect(grokBotRow({ id: "x", name: "Scout", hasUnread: true })).toMatchObject({ name: "Scout", unread: 1 });
    // A timestamp from a wrong clock must not land on the heatmap.
    expect(grokBotRow({ id: "x", name: "Scout", lastActivityAt: 12 })).toMatchObject({ updatedAt: 0 });
    expect(grokBotRow({ id: "x", name: "Scout", isHiddenFromSidebar: true })).toMatchObject({ hidden: true });
  });

  test("one card per bot, each with its own identity, line, and Needs You state", () => {
    const app = { provider: "grok-bot", pid: 42, project: "pi", topic: "Improving Pi", attention: "", window: { address: "0x1" }, resources: { cpuPct: 4, rss: 900, processes: 12, gpuMemory: null } };
    const sessions: any[] = [app, { provider: "claude", project: "atmos", topic: "Improving atmos", attention: "" }];
    attachGrokBotRoster(sessions, { selected: "8def009d-7484-4ac4-a961-d49a32305685", bots: [
      { id: "14132727-3b9d-4f83-be58-8094b3f861ff", name: "Chief of Staff", lastText: "Docker enabled and verified", unread: 2, awaiting: false, updatedAt: 1_700_000_000_000 },
      { id: "8def009d-7484-4ac4-a961-d49a32305685", name: "QA Engineer", lastText: "shall I run the suite", unread: 0, awaiting: true, updatedAt: 1_699_000_000_000 },
      { id: "6ebe2665-c360-40f0-9eb0-ef3ca62f7a2f", name: "Hidden Bot", lastText: "not on the sidebar", unread: 9, hidden: true, updatedAt: 1_698_000_000_000 },
    ] });

    // Two visible bots replace the single app process; the hidden one gets no card.
    expect(sessions.map((session: any) => session.project)).toEqual(["Chief of Staff", "QA Engineer", "atmos"]);
    expect(sessions[0]).toMatchObject({
      pid: 42, name: "Grok Bot",
      session: "14132727-3b9d-4f83-be58-8094b3f861ff",
      sessionIds: ["14132727-3b9d-4f83-be58-8094b3f861ff"],
      topic: "Docker enabled and verified",
      topicAt: 1_700_000_000_000,
      attention: "done", attentionAction: "review",
      attentionReason: "has replies you have not read",
      attentionDetail: "2 unread · Docker enabled and verified",
      window: { address: "0x1" },
      // A bot is a hosted conversation, not a shell in a directory.
      cwd: "", repoRoot: "", git: null,
    });
    expect(sessions[1]).toMatchObject({
      session: "8def009d-7484-4ac4-a961-d49a32305685",
      attention: "waiting", attentionAction: "answer",
      attentionReason: "QA Engineer is waiting for your answer",
    });
    // Every bot shares the one Electron process, so its counters are reported
    // once — against the bot the app currently has open — not per card.
    expect(sessions[1].resources).toEqual({ cpuPct: 4, rss: 900, processes: 12, gpuMemory: null });
    expect(sessions[0].resources).toEqual({ cpuPct: null, rss: null, processes: null, gpuMemory: null });
    // Other providers are untouched.
    expect(sessions[2]).toMatchObject({ provider: "claude", project: "atmos", attention: "" });
  });

  test("the alert key does not move when one more reply arrives", () => {
    const before = grokBotAttention({ name: "Scout", unread: 3, lastText: "three headlines" });
    const after = grokBotAttention({ name: "Scout", unread: 4, lastText: "four headlines" });
    expect(before.attentionReason).toBe(after.attentionReason);
    expect(sessionEventId({ provider: "grok-bot", session: "6ebe2665-c360-40f0-9eb0-ef3ca62f7a2f" }))
      .toBe("grok-bot:6ebe2665-c360-40f0-9eb0-ef3ca62f7a2f");
    // A single reply reads as one, and the count still reaches the card.
    expect(grokBotAttention({ name: "Scout", unread: 1, lastText: "one" }).attentionDetail).toBe("1 unread · one");
  });

  test("no roster leaves the app's own card, labelled and honest", () => {
    const noRoster: any[] = [{ provider: "grok-bot", project: "pi", topic: "Improving Pi", attention: "" }];
    attachGrokBotRoster(noRoster, { present: false });
    expect(noRoster).toHaveLength(1);
    expect(noRoster[0]).toMatchObject({ project: "Grok Bot", topic: "Improving Pi", attention: "" });
    expect(noRoster[0].name).toBeUndefined();
  });
});

describe("zombie detection", () => {
  const now = Date.UTC(2026, 8, 5, 12);
  test("unattended + idle past the threshold is stale; attended or busy never is", () => {
    const old = now - STALE_AFTER_MS - 60_000;
    expect(sessionStaleness({ startedAt: old, topicAt: 0, hosts: [{ kind: "background", attachId: "2f866b35" }], window: null, busy: false }, now).stale).toBe(true);
    expect(sessionStaleness({ startedAt: old, topicAt: 0, hosts: [], window: null, busy: false }, now).stale).toBe(true);
    // Has a window a human can be sitting at → not a zombie however idle.
    expect(sessionStaleness({ startedAt: old, topicAt: 0, hosts: [{ kind: "herdr" }], window: { address: "0x1" }, busy: false }, now).stale).toBe(false);
    // Busy → not a zombie.
    expect(sessionStaleness({ startedAt: old, topicAt: 0, hosts: [{ kind: "background", attachId: "x" }], window: null, busy: true }, now).stale).toBe(false);
    // Recent prompt → not yet.
    expect(sessionStaleness({ startedAt: old, topicAt: now - 3600_000, hosts: [{ kind: "background", attachId: "x" }], window: null, busy: false }, now).stale).toBe(false);
  });
  test("idleSince is the newest of launch and last prompt", () => {
    expect(sessionStaleness({ startedAt: 1000, topicAt: 5000, hosts: [], window: null }, now).idleSince).toBe(5000);
    expect(sessionStaleness({ startedAt: 7000, topicAt: 0, hosts: [], window: null }, now).idleSince).toBe(7000);
  });
});

// Cursor's agent ships as one binary that is both a terminal session and the
// IDE's own worker, and its transcripts carry no timestamp field — so the two
// things worth pinning are which invocations are conversations, and that the
// only clock available is read correctly.
describe("Cursor", () => {
  test("a conversation is a card; the management commands are not", () => {
    expect(providerOf(["/home/u/.local/bin/cursor-agent"])).toBe("cursor");
    expect(providerOf(["cursor-agent", "fix the flaky test"])).toBe("cursor");
    expect(providerOf(["cursor-agent", "-p", "summarise this repo"])).toBe("cursor");
    // `agent` and `persist` are explicit session starts, not services.
    expect(providerOf(["cursor-agent", "agent", "fix the build"])).toBe("cursor");
    expect(providerOf(["cursor-agent", "persist"])).toBe("cursor");

    // The worker reads like a service and is not one: it is the process that
    // runs the agent when the conversation lives in the IDE instead of a
    // terminal, and it writes the transcripts this collector reads. Excluding
    // it left a machine driving Cursor entirely from the IDE — which is most of
    // them — with no Cursor session at all.
    expect(providerOf([
      "/home/u/.local/bin/cursor-agent", "--use-system-ca", "/home/u/index.js",
      "--api-key", "crsr_deadbeefdeadbeefdeadbeef", "--endpoint", "https://api2.cursor.sh",
      "worker", "start", "--worker-dir", "/home/u/repos/app", "--verbose",
    ])).toBe("cursor");
    for (const command of ["mcp", "plugin", "login", "logout", "update", "status", "whoami",
                           "models", "bedrock", "about", "create-chat", "generate-rule", "rule",
                           "install-shell-integration", "uninstall-shell-integration"])
      expect(providerOf(["cursor-agent", command]), command).toBeNull();

    // argv[0] still has to be the launcher, or `vim notes/cursor-agent` is an agent.
    expect(providerOf(["vim", "notes/cursor-agent"])).toBeNull();
  });

  test("the worker is recognised so its card can be marked unattended", () => {
    const argv = ["cursor-agent", "--api-key", "crsr_x", "worker", "start", "--worker-dir", "/home/u/repos/app"];
    expect(cursorIsWorker(argv)).toBe(true);
    // The IDE announces it in the environment too, which catches a future
    // invocation that no longer spells the subcommand out.
    expect(cursorIsWorker(["cursor-agent"], "CURSOR_AGENT_WORKER_EXTENSION=1\0")).toBe(true);
    // A terminal conversation is not a worker, however it was started.
    expect(cursorIsWorker(["cursor-agent"])).toBe(false);
    expect(cursorIsWorker(["cursor-agent", "fix the worker pool"], "CURSOR_INVOKED_AS=cursor-agent\0")).toBe(false);
    expect(cursorIsWorker(["cursor-agent", "agent", "go"])).toBe(false);
  });

  test("the live chat comes from the newest transcript, because inference cannot reach it", () => {
    // inferSessionIdsFromRecent only accepts a prompt within half an hour of
    // launch, which fits a terminal agent and not a worker that lives as long
    // as the IDE window. Observed: a worker launched 16:02:50 whose chat opened
    // at 16:34 — 31 minutes later, just outside that window.
    expect(cursorWorkspaceDir("/home/u/repos/four-monorepo")).toBe("home-u-repos-four-monorepo");
    expect(cursorWorkspaceDir("/home/u/repos/app/")).toBe("home-u-repos-app");
    expect(cursorWorkspaceDir("relative/path")).toBe("");
    expect(cursorWorkspaceDir("")).toBe("");

    const older = "11111111-1111-4111-8111-111111111111";
    const newer = "22222222-2222-4222-8222-222222222222";
    const chat = cursorCurrentChat("/base", "/home/u/repos/app",
      () => [older, newer, "not-a-chat-id"],
      (path: string) => path.includes(newer) ? 2000 : 1000);
    expect(chat.session).toBe(newer);
    expect(chat.path).toBe(`/base/projects/home-u-repos-app/agent-transcripts/${newer}/${newer}.jsonl`);
    // No transcripts at all is a worker that has never been asked anything —
    // still a session, just without a topic.
    expect(cursorCurrentChat("/base", "/home/u/repos/app", () => [], () => 0).session).toBe("");
    expect(cursorCurrentChat("/base", "", () => [older], () => 1).session).toBe("");
  });

  test("a dashed project directory resolves against the filesystem, not by guessing", () => {
    // "/" becomes "-", which is ambiguous the moment a directory name contains
    // a dash: home-jttraino-repos-four-monorepo is .../four-monorepo, not
    // .../four/monorepo. Verified against the real tree this was written on.
    const tree = new Set(["/home", "/home/u", "/home/u/repos", "/home/u/repos/four-monorepo",
                          "/home/u/repos/four-monorepo/four-os"]);
    const exists = (path: string) => tree.has(path);
    expect(cursorProjectPath("home-u-repos-four-monorepo", exists)).toBe("/home/u/repos/four-monorepo");
    expect(cursorProjectPath("home-u-repos-four-monorepo-four-os", exists)).toBe("/home/u/repos/four-monorepo/four-os");
    expect(cursorProjectPath("home-u-repos", exists)).toBe("/home/u/repos");
    // Unresolvable, Cursor's own placeholder, and its bookkeeping files all
    // yield nothing rather than a fabricated path.
    expect(cursorProjectPath("home-u-repos-gone", exists)).toBe("");
    expect(cursorProjectPath("empty-window", exists)).toBe("");
    expect(cursorProjectPath(".agent-data-cleanup-2026-09-16", exists)).toBe("");
    expect(cursorProjectPath("", exists)).toBe("");
    // A pathological name is refused rather than walked.
    expect(cursorProjectPath(Array(80).fill("x").join("-"), exists)).toBe("");
  });

  test("the prompt is unwrapped from its envelope", () => {
    expect(cursorUserText({ content: [{ type: "text", text: "<timestamp>Wednesday, Sep 16, 2026, 3:37 PM (UTC-4)</timestamp>\n<user_query>\nload the startup context\n</user_query>" }] }))
      .toBe("load the startup context");
    // No envelope, string content, and a timestamp with no query.
    expect(cursorUserText({ content: [{ type: "text", text: "plain prompt" }] })).toBe("plain prompt");
    expect(cursorUserText({ content: "plain string" })).toBe("plain string");
    expect(cursorUserText({ content: [{ type: "text", text: "<timestamp>x</timestamp>" }] })).toBe("");
    // Non-text blocks (tool calls) are not prompt text.
    expect(cursorUserText({ content: [{ type: "tool_use", name: "Read" }] })).toBe("");
    expect(cursorUserText(null)).toBe("");
  });

  test("the injected <timestamp> is the only clock, so it is parsed not guessed", () => {
    // Local 3:37 PM at UTC-4 is 19:37Z. Date.parse reads this string
    // inconsistently and drops the offset on some builds, hence the regex.
    expect(cursorTimestamp("<timestamp>Wednesday, Sep 16, 2026, 3:37 PM (UTC-4)</timestamp>"))
      .toBe(Date.UTC(2026, 8, 16, 19, 37));
    expect(cursorTimestamp("<timestamp>Monday, Jan 5, 2026, 12:05 AM (UTC+0)</timestamp>"))
      .toBe(Date.UTC(2026, 0, 5, 0, 5));
    expect(cursorTimestamp("<timestamp>Tuesday, Mar 3, 2026, 12:30 PM (UTC+5:30)</timestamp>"))
      .toBe(Date.UTC(2026, 2, 3, 7, 0));
    // Unparseable, absent, and a year that would sort above every real row.
    expect(cursorTimestamp("<timestamp>sometime last week</timestamp>")).toBe(0);
    expect(cursorTimestamp("no tag here")).toBe(0);
    expect(cursorTimestamp("<timestamp>Friday, Sep 16, 2099, 3:37 PM (UTC-4)</timestamp>")).toBe(0);
    expect(cursorTimestamp(null)).toBe(0);
  });

  test("turn_ended is a real busy signal, unlike a terminal title", () => {
    const user = JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "go" }] } });
    const assistant = JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "working" }] } });
    const ended = JSON.stringify({ type: "turn_ended", status: "success" });
    expect(cursorTranscriptBusy(`${user}\n${assistant}\n${ended}`)).toBe(false);
    expect(cursorTranscriptBusy(`${user}\n${assistant}`)).toBe(true);
    // Waiting on the model to start is not the agent working.
    expect(cursorTranscriptBusy(user)).toBe(false);
    expect(cursorTranscriptBusy("")).toBe(false);
    expect(cursorTranscriptBusy("{not json")).toBe(false);
    // Trailing blank lines from a partially flushed write must not hide it.
    expect(cursorTranscriptBusy(`${user}\n${assistant}\n\n`)).toBe(true);
  });

  test("chats, prompts and projects reach the snapshot, honouring CURSOR_HOME", async () => {
    const root = join(testRoot, "cursor-home");
    const repo = join(testRoot, "cursor-work", "my-repo");
    mkdirSync(repo, { recursive: true });
    // The directory name is the repo path with "/" replaced by "-".
    const encoded = repo.replace(/^\//, "").replace(/\//g, "-");
    const chat = "9c5f00fd-a247-4c9c-ae2c-5188251d7b81";
    const dir = join(root, "projects", encoded, "agent-transcripts", chat);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date();
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][stamp.getUTCMonth()];
    const hour = stamp.getUTCHours() % 12 || 12;
    const meridiem = stamp.getUTCHours() < 12 ? "AM" : "PM";
    const minute = String(stamp.getUTCMinutes()).padStart(2, "0");
    writeFileSync(join(dir, `${chat}.jsonl`), [
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text:
        `<timestamp>Today, ${month} ${stamp.getUTCDate()}, ${stamp.getUTCFullYear()}, ${hour}:${minute} ${meridiem} (UTC+0)</timestamp>\n<user_query>\nwire up the collector\n</user_query>` }] } }),
      JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "on it" }] } }),
      JSON.stringify({ type: "turn_ended", status: "success" }),
    ].join("\n") + "\n");
    // Cursor's placeholder for a window with no folder open contributes nothing.
    mkdirSync(join(root, "projects", "empty-window"), { recursive: true });

    const home = join(testRoot, "cursor-home-empty");
    mkdirSync(home, { recursive: true });
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: home, USER: "tester", CURSOR_HOME: root, XDG_STATE_HOME: join(home, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);

    expect(snap.ai.providers.cursor.present).toBe(true);
    expect(snap.ai.providers.cursor.sessions).toBe(1);
    expect(snap.ai.providers.cursor.prompts).toBe(1);
    // The transcript ends in turn_ended, so nothing is reported as working.
    expect(snap.ai.providers.cursor.busy).toBe(0);
    expect(snap.ai.counts.cursor.today).toBe(1);
    const row = snap.ai.recent.find((entry: any) => entry.provider === "cursor");
    expect(row).toMatchObject({ provider: "cursor", session: chat, text: "wire up the collector" });
    // The ambiguous dashed directory resolved back to the real repo.
    expect(row.project).toContain("my-repo");
    // A real timestamp, not the file mtime standing in for one.
    expect(row.activityCell).toBeGreaterThanOrEqual(0);
  });

  test("a transcript beats a window title, and a registry beats both", () => {
    // Cursor's window title is the IDE's, so it says nothing about this
    // conversation; its transcript does. The order is what matters here.
    expect(sessionBusyState({ provider: "cursor", transcriptBusy: true, titleBusy: false })).toBe(true);
    expect(sessionBusyState({ provider: "cursor", transcriptBusy: false, titleBusy: true, turnBusy: true })).toBe(false);
    // An agent that reports its own state still outranks the transcript.
    expect(sessionBusyState({ provider: "cursor", registryBusy: false, transcriptBusy: true })).toBe(false);
    expect(sessionBusyState({ provider: "claude", registryBusy: true, titleBusy: false })).toBe(true);
    // Untouched for everyone else: Grok trusts only the inhibitor, others OR.
    expect(sessionBusyState({ provider: "grok", titleBusy: true, turnBusy: false })).toBe(false);
    expect(sessionBusyState({ provider: "grok", turnBusy: true })).toBe(true);
    expect(sessionBusyState({ provider: "codex", titleBusy: true })).toBe(true);
    expect(sessionBusyState({ provider: "codex", turnBusy: true })).toBe(true);
    expect(sessionBusyState({ provider: "codex" })).toBe(false);
    // A missing transcript must not read as "not busy" and shadow the title.
    expect(sessionBusyState({ provider: "cursor", transcriptBusy: null, titleBusy: true })).toBe(true);
  });

  test("a rule-injected turn is indistinguishable from a human prompt, and is not guessed at", () => {
    // Observed in real transcripts: Cursor's hooks and rules inject their own
    // turns as role "user", wrapped in <user_query>, carrying a <timestamp>,
    // positioned after turn_ended — structurally identical to something typed
    // by a person, with no metadata field to separate them. So both are
    // reported. This is deliberate: the alternative is a content heuristic
    // that would quietly drop real prompts, and this project prefers observing
    // a format to guessing at one. Revisit if Cursor ever marks them.
    const injected = { content: [{ type: "text", text: "<timestamp>Wednesday, Sep 16, 2026, 4:42 PM (UTC-4)</timestamp>\n<user_query>Briefly inform the user about the task result.</user_query>" }] };
    const typed = { content: [{ type: "text", text: "<timestamp>Wednesday, Sep 16, 2026, 4:38 PM (UTC-4)</timestamp>\n<user_query>\nlet's do az login\n</user_query>" }] };
    expect(cursorUserText(injected)).toBe("Briefly inform the user about the task result.");
    expect(cursorUserText(typed)).toBe("let's do az login");
    // Same shape, same wrapper, same clock: nothing to branch on.
    expect(cursorTimestamp(JSON.stringify(injected.content))).toBeGreaterThan(0);
    expect(cursorTimestamp(JSON.stringify(typed.content))).toBeGreaterThan(0);
  });

  test("a Cursor API key is redacted like every other vendor prefix", () => {
    // Worded to isolate the prefix rule: "token is <value>" would be caught by
    // the stronger key-name rule instead, which redacts the prefix too.
    expect(safePrompt("rotate crsr_23c5c84eabae6848bfff5d17542c9c59 please")).toBe("rotate crsr_[redacted] please");
    expect(safePrompt("cursor-agent --api-key crsr_23c5c84eabae6848bfff5d17542c9c59 worker"))
      .toContain("--api-key [redacted]");
  });
});

describe("outbound usage gate in a real collector run", () => {
  // A stand-in `claude` records each invocation. It is first on a PATH that
  // holds no real claude, so nothing here can reach an account.
  const root = join(testRoot, "usage-gate");
  const home = join(root, "home");
  const marker = join(root, "claude-calls");
  const fakeBin = join(root, "bin");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".grok"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  // On a print-mode call it also copies the throttle file, which shows what was
  // on disk at the moment the CLI started.
  const seen = join(root, "claude-auth-refresh.seen");
  const throttle = join(home, "state", "infomarchy", "claude-auth-refresh.json");
  writeFileSync(join(fakeBin, "claude"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(marker)}\nif [ "$1" = "-p" ]; then cp ${JSON.stringify(throttle)} ${JSON.stringify(seen)}; fi\n`);
  chmodSync(join(fakeBin, "claude"), 0o755);
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt: 1000 } }), { mode: 0o600 });
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ a: { key: "x".repeat(40), expires_at: "2999-01-01T00:00:00Z" } }), { mode: 0o600 });
  const collect = async (args: string[], env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts"), ...args], {
      env: { HOME: home, USER: "tester", XDG_STATE_HOME: join(home, "state"), OMARCHY_PATH: join(root, "no-omarchy"), PATH: `${fakeBin}:/usr/bin:/bin`, OLLAMA_HOST: "http://127.0.0.1:9",
        INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1", ...env },
      stdout: "pipe", stderr: "pipe",
    });
    await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
  };
  // The collector also runs the local `claude agents --json` listing; only
  // print-mode calls reach the model.
  const calls = () => existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").filter(line => line.startsWith("-p ")) : [];

  test("opted in but with the USAGE card hidden, nothing runs", async () => {
    await collect(["--id", "bg"], { INFOMARCHY_ALLOW_CLAUDE_REFRESH: "1", INFOMARCHY_ALLOW_GROK_BILLING: "1" });
    expect(calls()).toEqual([]);
    expect(existsSync(join(home, "state", "infomarchy", "grok-billing.json"))).toBe(false);
  });

  test("visible but not opted in, nothing runs", async () => {
    await collect(["--id", "bg", "--usage-visible"], {});
    expect(calls()).toEqual([]);
  });

  test("opted in and visible, an expired token gets one refresh", async () => {
    await collect(["--id", "bg", "--usage-visible"], { INFOMARCHY_ALLOW_CLAUDE_REFRESH: "1" });
    expect(calls()).toEqual(["-p ping --max-turns 0 --output-format json"]);
    // The attempt is recorded in the shared state file before the CLI runs.
    expect(JSON.parse(readFileSync(seen, "utf8")).attemptedAt).toBeGreaterThan(0);
  });

  test("HARD REFRESH does not bypass the 15-minute limit, from either instance", async () => {
    const env = { INFOMARCHY_ALLOW_CLAUDE_REFRESH: "1" };
    await collect(["--id", "bg", "--usage-visible", "--force-refresh"], env);
    await collect(["--id", "bg", "--usage-visible", "--force-refresh"], env);
    await collect(["--id", "overlay", "--usage-visible", "--force-refresh"], env);
    expect(calls()).toHaveLength(1);
  });

  test("a throttle file that cannot be written means no refresh", async () => {
    // A directory where the attempt record goes makes the write fail, and the
    // refresh fails closed rather than running without a clock.
    const state = join(root, "unwritable-state");
    mkdirSync(join(state, "infomarchy", "claude-auth-refresh.json"), { recursive: true, mode: 0o700 });
    const before = calls().length;
    await collect(["--id", "bg", "--usage-visible"], { INFOMARCHY_ALLOW_CLAUDE_REFRESH: "1", XDG_STATE_HOME: state });
    expect(calls()).toHaveLength(before);
  });
});

describe("container snapshot", () => {
  test("demo data includes a containers card payload without host paths", async () => {
    const home = join(testRoot, "demo-home");
    mkdirSync(join(home, "state"), { recursive: true });
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts"), "--demo"], {
      env: { HOME: home, USER: "tester", XDG_STATE_HOME: join(home, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);
    expect(snap.containers).toMatchObject({ present: true, engine: "docker", up: 3, total: 4 });
    expect(snap.containers.items.map((item: any) => item.label)).toEqual(["search", "proxy", "db", "worker"]);
    expect(JSON.stringify(snap.containers)).not.toContain("/home/");
  });
});

describe("usage opt-ins and Grok billing", () => {
  test("Grok credits config uses 0-100 percents and product rows", () => {
    const parsed = parseGrokCreditsConfig({
      config: {
        creditUsagePercent: 17,
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-09-14T07:26:13Z" },
        productUsage: [{ product: "GrokBuild", usagePercent: 14 }, { product: "GrokVoice", usagePercent: 3 }],
      },
    });
    expect(parsed).toEqual({
      percent: 0.17,
      resetsAt: "2026-09-14T07:26:13Z",
      products: [{ label: "BUILD", percent: 0.14 }, { label: "VOICE", percent: 0.03 }],
    });
    const log = grokBillingFromUnifiedLog(JSON.stringify({
      msg: "billing: fetched credits config",
      ctx: { config: { creditUsagePercent: 16, currentPeriod: { end: "2026-09-14T07:26:13Z" }, productUsage: [] } },
    }) + "\n");
    expect(log?.percent).toBe(0.16);
    const dir = join(testRoot, "grok-billing");
    mkdirSync(dir, { recursive: true });
    const reset = new Date(Date.now() + 86_400_000).toISOString();
    writeFileSync(join(dir, "grok-billing.json"), JSON.stringify({
      limits: [{ label: "WEEKLY", percent: 0.17, resetsAt: reset }, { label: "BUILD", percent: 0.14, resetsAt: reset }],
    }));
    expect(grokObservedLimits(dir, true).map((row: any) => row.label)).toEqual(["WEEKLY", "BUILD"]);
    expect(grokObservedLimits(dir, true)[0].percent).toBe(0.17);
  });

  test("Grok billing refresh is due after 60s, or after 10s on force", () => {
    const stamp = 1_000_000;
    const fresh = { attemptedAt: stamp - GROK_BILLING_REFRESH_MS + 1, limits: [{ label: "WEEKLY", percent: 0.02 }] };
    expect(grokBillingRefreshDue(fresh, stamp)).toBe(false);
    expect(grokBillingRefreshDue(fresh, stamp, true)).toBe(true);
    // Force skips the cache, not the floor: a click right after an attempt waits.
    expect(grokBillingRefreshDue({ attemptedAt: stamp - GROK_BILLING_FORCE_FLOOR_MS + 1 }, stamp, true)).toBe(false);
    expect(grokBillingRefreshDue({ attemptedAt: stamp - GROK_BILLING_FORCE_FLOOR_MS }, stamp, true)).toBe(true);
    expect(grokBillingRefreshDue({ attemptedAt: stamp - GROK_BILLING_REFRESH_MS, limits: [{ label: "WEEKLY", percent: 0.02 }] }, stamp)).toBe(true);
    expect(grokBillingRefreshDue({ attemptedAt: stamp, limits: [] }, stamp)).toBe(false);
    expect(grokBillingRefreshDue({}, stamp)).toBe(true);
    expect(forceRefreshRequested(["bun", "collector.ts"])).toBe(false);
    expect(forceRefreshRequested(["bun", "collector.ts", "--force-refresh"])).toBe(true);
    // Only the argument forces. An inherited environment would force every tick.
    const previous = process.env.INFOMARCHY_FORCE_REFRESH;
    process.env.INFOMARCHY_FORCE_REFRESH = "1";
    try {
      expect(forceRefreshRequested(["bun", "collector.ts"])).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.INFOMARCHY_FORCE_REFRESH;
      else process.env.INFOMARCHY_FORCE_REFRESH = previous;
    }
  });

  test("outbound usage calls are off unless explicitly allowed and the USAGE card is visible", () => {
    const shown = ["bun", "collector.ts", "--id", "bg", "--usage-visible"];
    const hidden = ["bun", "collector.ts", "--id", "bg"];
    expect(usageCardVisible(shown)).toBe(true);
    expect(usageCardVisible(hidden)).toBe(false);
    expect(grokBillingAllowed({}, shown)).toBe(false);
    expect(grokBillingAllowed({ INFOMARCHY_ALLOW_GROK_BILLING: "0" }, shown)).toBe(false);
    expect(grokBillingAllowed({ INFOMARCHY_ALLOW_GROK_BILLING: "true" }, shown)).toBe(false);
    expect(grokBillingAllowed({ INFOMARCHY_ALLOW_GROK_BILLING: "1" }, shown)).toBe(true);
    expect(grokBillingAllowed({ INFOMARCHY_ALLOW_GROK_BILLING: "1" }, hidden)).toBe(false);
    // The old skip switch never enables anything.
    expect(grokBillingAllowed({ INFOMARCHY_SKIP_GROK_BILLING: "0" }, shown)).toBe(false);
    expect(claudeRefreshAllowed({}, shown)).toBe(false);
    expect(claudeRefreshAllowed({ INFOMARCHY_ALLOW_CLAUDE_REFRESH: "0" }, shown)).toBe(false);
    expect(claudeRefreshAllowed({ INFOMARCHY_ALLOW_CLAUDE_REFRESH: "1" }, shown)).toBe(true);
    expect(claudeRefreshAllowed({ INFOMARCHY_ALLOW_CLAUDE_REFRESH: "1" }, hidden)).toBe(false);
    expect(claudeRefreshAllowed({ INFOMARCHY_SKIP_CLAUDE_USAGE: "0" }, shown)).toBe(false);
  });

  test("the Claude CLI refresh is due only when expired, from the wallpaper, once per 15 minutes", () => {
    const minute = 60_000, stamp = 100 * minute;
    expect(claudeRefreshDue(0, stamp, true, "bg")).toBe(true);
    expect(claudeRefreshDue(0, stamp, false, "bg")).toBe(false);
    expect(claudeRefreshDue(0, stamp, true, "overlay")).toBe(false);
    expect(claudeRefreshDue(stamp - 14 * minute, stamp, true, "bg")).toBe(false);
    expect(claudeRefreshDue(stamp - 15 * minute, stamp, true, "bg")).toBe(true);
    // A clock that moved backwards keeps the limit rather than lifting it.
    expect(claudeRefreshDue(stamp + minute, stamp, true, "bg")).toBe(false);
  });

  test("Claude auth help follows status and OAuth expiry is explicit", () => {
    expect(normalizeUsage({authHelpText: "Run claude auth login", limits: [{label:"Weekly", percent:0.2}]}).authHelpText).toBe("");
    expect(normalizeUsage({usageStatusText: "expired", authHelpText: "Sign in"}).authHelpText).toBe("Sign in");
    expect(claudeOauthExpiredAt(1000, 1001)).toBe(true);
    expect(claudeOauthExpiredAt(2000, 1001)).toBe(false);
  });
});

describe("Grok billing without token snapshots", () => {
  test("attaches observed limits to session-only usage without inventing tokens", () => {
    const dir = join(testRoot, "grok-session-billing");
    mkdirSync(dir, { recursive: true });
    const sessions = normalizeUsage({ name: "Grok", totalSessions: 3, todaySessions: 1, modelSessions: { grok: 3 }, limits: [] });
    expect(withGrokObservedLimits(sessions, dir, true).limits).toEqual([]);
    writeFileSync(join(dir, "grok-billing.json"), JSON.stringify({ limits: [{ label: "WEEKLY", percent: 0.17 }] }));
    const result = withGrokObservedLimits(sessions, dir, true);
    expect(result.limits[0].percent).toBe(0.17);
    expect(result.tierLabel).toBe("weekly");
    expect(result.hasTokenData).toBe(false);
    expect(result.todaySessions).toBe(1);
    expect(result.totalSessions).toBe(3);
    expect(result.models).toEqual(sessions.models);
    expect(result.usageStatusText).toContain("session counts");
    expect(sessions.limits).toEqual([]);
    // A new billing result must be visible even when the local record is cached.
    writeFileSync(join(dir, "grok-billing.json"), JSON.stringify({ limits: [{ label: "WEEKLY", percent: 0.28 }] }));
    expect(withGrokObservedLimits(sessions, dir, true).limits[0].percent).toBe(0.28);
    const tokens = normalizeUsage({ name: "Grok", todayTotalTokens: 100, limits: [] });
    expect(withGrokObservedLimits(tokens, dir, true).usageStatusText).toContain("token totals");
    // With the billing opt-in off, a file left from an earlier opt-in is not shown.
    expect(grokObservedLimits(dir, false)).toEqual([]);
    expect(withGrokObservedLimits(sessions, dir, false)).toBe(sessions);
  });

  test("a billing window that has already reset is not shown", () => {
    const dir = join(testRoot, "grok-billing-expired");
    mkdirSync(dir, { recursive: true });
    const stamp = Date.UTC(2026, 8, 14, 12);
    writeFileSync(join(dir, "grok-billing.json"), JSON.stringify({
      limits: [{ label: "WEEKLY", percent: 0.9, resetsAt: new Date(stamp - 3_600_000).toISOString() }],
    }));
    expect(grokObservedLimits(dir, true, stamp)).toEqual([]);
    expect(grokObservedLimits(dir, true, stamp - 7_200_000)[0].percent).toBe(0.9);
    // Only the rows past their reset go; a row with no reset time stays.
    writeFileSync(join(dir, "grok-billing.json"), JSON.stringify({
      limits: [{ label: "WEEKLY", percent: 0.9, resetsAt: new Date(stamp).toISOString() }, { label: "BUILD", percent: 0.2 }],
    }));
    expect(grokObservedLimits(dir, true, stamp).map((row: any) => row.label)).toEqual(["BUILD"]);
  });
});

describe("Grok billing backoff and mutual exclusion", () => {
  test("without the opt-in no request is made and no billing state is written", async () => {
    const directory = join(testRoot, "billing-default-off");
    let calls = 0;
    const previous = process.env.INFOMARCHY_ALLOW_GROK_BILLING;
    delete process.env.INFOMARCHY_ALLOW_GROK_BILLING;
    try {
      await refreshGrokBilling({ directory, force: true, readLog: () => "", fetchBilling: async () => { calls++; return { creditUsagePercent: 25 }; } });
      await refreshGrokBilling({ directory, enabled: false, force: true, readLog: () => "", fetchBilling: async () => { calls++; return { creditUsagePercent: 25 }; } });
    } finally {
      if (previous !== undefined) process.env.INFOMARCHY_ALLOW_GROK_BILLING = previous;
    }
    expect(calls).toBe(0);
    expect(existsSync(join(directory, "grok-billing.json"))).toBe(false);
  });

  test("failed first fetch backs off, expires after 60 seconds, and allows hard refresh", async () => {
    const directory = join(testRoot, "billing-failure");
    let calls = 0;
    const options = { directory, enabled: true, readLog: () => "", fetchBilling: async () => { calls++; return null; } };
    await refreshGrokBilling({ ...options, stamp: 1_000_000 });
    await refreshGrokBilling({ ...options, stamp: 1_000_001 });
    expect(calls).toBe(1);
    await refreshGrokBilling({ ...options, stamp: 1_060_000 });
    expect(calls).toBe(2);
    await refreshGrokBilling({ ...options, stamp: 1_060_001, force: true });
    expect(calls).toBe(2);
    await refreshGrokBilling({ ...options, stamp: 1_060_000 + GROK_BILLING_FORCE_FLOOR_MS, force: true });
    expect(calls).toBe(3);
  });

  test("overlapping collectors share a lock, including hard refresh, and release after errors", async () => {
    const directory = join(testRoot, "billing-overlap");
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const options = { directory, enabled: true, stamp: 2_000_000, readLog: () => "" };
    const first = refreshGrokBilling({ ...options, fetchBilling: async () => {
      calls++;
      entered();
      await blocked;
      throw new Error("simulated interrupted fetch");
    } });
    try {
      await started;
      expect(JSON.parse(readFileSync(join(directory, "grok-billing.json"), "utf8")).attemptedAt).toBe(options.stamp);
      // Past the force floor, so only the lock can be what stops this one.
      await refreshGrokBilling({ ...options, stamp: options.stamp + GROK_BILLING_FORCE_FLOOR_MS, force: true, fetchBilling: async () => { calls++; return null; } });
      expect(calls).toBe(1);
    } finally { release(); await first; }
    await refreshGrokBilling({ ...options, stamp: options.stamp + GROK_BILLING_FORCE_FLOOR_MS, force: true, fetchBilling: async () => { calls++; return { creditUsagePercent: 25 }; } });
    expect(calls).toBe(2);
    expect(grokObservedLimits(directory, true)[0].percent).toBe(0.25);
    // A later outage preserves the successful result while recording backoff.
    await refreshGrokBilling({ ...options, stamp: 2_070_000, fetchBilling: async () => null });
    expect(grokObservedLimits(directory, true)[0].percent).toBe(0.25);
  });

  test("a killed collector releases its lock for the next hard refresh", async () => {
    const directory = join(testRoot, "billing-killed");
    const script = `import { refreshGrokBilling } from ${JSON.stringify(join(import.meta.dir, "collector.ts"))};
      await refreshGrokBilling({ directory: process.argv[1], enabled: true, force: true, readLog: () => "",
        fetchBilling: async () => { console.log("locked"); await Bun.sleep(60000); return null; } });`;
    const child = Bun.spawn([process.execPath, "-e", script, directory], { stdout: "pipe", stderr: "ignore" });
    try {
      const reader = child.stdout.getReader();
      const chunk = await reader.read();
      expect(new TextDecoder().decode(chunk.value).trim()).toBe("locked");
      reader.releaseLock();
      child.kill("SIGKILL");
      await child.exited;
      let called = false;
      await refreshGrokBilling({ directory, enabled: true, force: true, stamp: Date.now() + GROK_BILLING_FORCE_FLOOR_MS, readLog: () => "", fetchBilling: async () => { called = true; return null; } });
      expect(called).toBe(true);
    } finally { await terminate(child); }
  });

  test("a planted lock symlink is refused without touching its target", async () => {
    const directory = join(testRoot, "billing-lock-symlink");
    mkdirSync(directory, { recursive: true });
    const target = join(testRoot, "lock-victim");
    writeFileSync(target, "must survive");
    symlinkSync(target, join(directory, "grok-billing.lock"));
    let called = false;
    await refreshGrokBilling({ directory, enabled: true, force: true, fetchBilling: async () => { called = true; return null; }, readLog: () => "" });
    expect(called).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("must survive");
  });
});

// Muse writes sessions/YYYY/MM/DD/<session-id>/session.jsonl. These records use
// the field names the real binary wrote (1.4.14, `muse exec --provider echo
// --json`): a prompt is runtime.user_intent.accepted with semantic_kind "chat"
// on the main surface, its text is in model_messages, and recorded_at is in
// MICROseconds. Token usage is deliberately not read (see museUserPrompt).
describe("Muse session history", () => {
  const SID = "01a1c384-aaff-74a1-931b-0188aee342e0";
  const intent = (text: string, micros: number, over: Record<string, any> = {}) => ({
    schema_version: 1, sequence: 13, recorded_at: micros, record_type: "event", durability: "durable",
    payload_type: "runtime.user_intent.accepted", payload_schema_version: 1,
    payload: {
      bindings: [], delivery_policy: "session_current", intent_id: "01a1c384-ac98-7c03-b12a-d58e03cec206",
      model_messages: [{ content: [{ kind: "text", text }] }], refill_blocks: [{ kind: "text", text }],
      semantic_kind: { kind: "chat" }, source_session_id: SID, surface: "main", wake_policy: "start_once", ...over,
    },
  });
  const metadata = (workspace: string, micros: number) => ({
    schema_version: 1, sequence: 2, recorded_at: micros, record_type: "event", durability: "durable",
    payload_type: "runtime.session.metadata", payload_schema_version: 1,
    payload: { kind: "metadata", record: { build: { semver: "1.4.14", sha: "dec7d7497f" }, provider_id: "echo", workspace_root: workspace } },
  });

  test("a typed prompt is read from model_messages, with microseconds turned into milliseconds", () => {
    const got = museUserPrompt(intent("say hello", 1_794_281_614_509_745));
    expect(got).toEqual({ ts: 1_794_281_614_509, text: "say hello", session: SID });
    expect(museUserPrompt(intent("one", 1_000_000_000_000_000, { model_messages: [{ content: [{ kind: "text", text: "one" }, { kind: "image", data: "x" }, { kind: "text", text: "two" }] }] }))?.text).toBe("one\ntwo");
  });

  test("only what the user typed on the main surface counts", () => {
    const micros = Date.now() * 1000;
    expect(museUserPrompt(intent("x", micros, { semantic_kind: { kind: "reminder" } }))).toBeNull();
    expect(museUserPrompt(intent("x", micros, { surface: "subagent" }))).toBeNull();
    expect(museUserPrompt(intent("   ", micros))).toBeNull();
    expect(museUserPrompt({ ...intent("x", micros), payload_type: "runtime.user_intent.materialized" })).toBeNull();
    expect(museUserPrompt({ ...intent("x", micros), recorded_at: "soon" })).toBeNull();
    expect(museUserPrompt(null)).toBeNull();
    expect(museUserPrompt({ payload_type: "runtime.user_intent.accepted", payload: "text" })).toBeNull();
  });

  test("the working directory comes from the session metadata record only", () => {
    expect(museWorkspaceRoot(metadata("/home/tester/Work", 1))).toBe("/home/tester/Work");
    expect(museWorkspaceRoot(intent("x", 1))).toBe("");
    expect(museWorkspaceRoot({ payload_type: "runtime.session.metadata", payload: { record: { workspace_root: 7 } } })).toBe("");
  });

  test("a real collector run lists Muse prompts, skips subagents, symlinks and non-sessions, and redacts", async () => {
    const root = join(testRoot, "muse-home");
    const day = join(root, ".local", "share", "muse", "sessions", "2026", "11", "09");
    const now = Date.now() * 1000;
    const write = (id: string, lines: any[], extra: string[] = []) => {
      const dir = join(day, id);
      mkdirSync(dir, { recursive: true });
      // A 150 KB record of no interest sits between the lines, as in a real session.
      writeFileSync(join(dir, "session.jsonl"), [JSON.stringify(lines[0]), JSON.stringify({ payload_type: "runtime.session", payload: { pad: "x".repeat(150_000) } }), ...lines.slice(1).map(l => JSON.stringify(l)), ...extra].join("\n") + "\n");
      return dir;
    };
    const main = write(SID, [
      metadata(join(root, "Work"), now),
      intent("deploy with password: very-secret-value", now),
      intent("inner reminder", now + 1, { semantic_kind: { kind: "reminder" } }),
      intent("second prompt", now + 2000),
    ]);
    // Subagent sessions live inside the session and are never opened.
    mkdirSync(join(main, "subagent", "01a1c384-aced-7e63-a2f7-ab2b85af3a0d"), { recursive: true });
    writeFileSync(join(main, "subagent", "01a1c384-aced-7e63-a2f7-ab2b85af3a0d", "session.jsonl"), JSON.stringify(intent("subagent prompt", now)) + "\n");
    // A symlinked session directory and a dot-directory are not sessions.
    const outside = join(root, "outside", "01a1c384-bbbb-74a1-931b-0188aee342e1");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "session.jsonl"), JSON.stringify(intent("planted prompt", now)) + "\n");
    symlinkSync(outside, join(day, "01a1c384-bbbb-74a1-931b-0188aee342e1"));
    // A real session directory whose session.jsonl is a symlink is skipped too.
    const linked = join(day, "01a1c384-cccc-74a1-931b-0188aee342e2");
    mkdirSync(linked, { recursive: true });
    symlinkSync(join(outside, "session.jsonl"), join(linked, "session.jsonl"));
    mkdirSync(join(day, ".msp-view-g6"), { recursive: true });
    writeFileSync(join(day, ".msp-view-g6", "session.jsonl"), JSON.stringify(intent("hidden prompt", now)) + "\n");

    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: root, USER: "tester", XDG_STATE_HOME: join(root, "state"), PATH: "/usr/bin:/bin", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_CONTAINERS: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const snap = decodeFrames(output);
    expect(snap.ai.providers.muse).toEqual({ present: true, prompts: 2, sessions: 1 });
    const rows = snap.ai.recent.filter((r: any) => r.provider === "muse");
    expect(rows.map((r: any) => r.text).sort()).toEqual(["deploy with password: [redacted]", "second prompt"]);
    expect(rows[0]).toMatchObject({ session: SID, project: "~/Work" });
    rmSync(root, { recursive: true, force: true });
  });

  test("no Muse data directory means the provider is absent, not an empty one", async () => {
    const root = join(testRoot, "muse-none");
    mkdirSync(root, { recursive: true });
    const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
      env: { HOME: root, USER: "tester", XDG_STATE_HOME: join(root, "state"), PATH: "/usr/bin:/bin", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_CONTAINERS: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(decodeFrames(output).ai.providers.muse).toEqual({ present: false });
    rmSync(root, { recursive: true, force: true });
  });
});

describe("topic refinement never holds the snapshot", () => {
  const stamp = 1_800_000_000_000;
  const entry = (session: string, text: string, ts = stamp - 1000) => ({ provider: "claude", session, text, ts });
  const live = (id: string, extra: any = {}) => ({ provider: "claude", pid: 4242, session: id, sessionIds: [id], project: "infomarchy", cwd: "/home/u/infomarchy", ...extra });
  const A = "aaaaaaaa-1111-2222-3333-444444444444", B = "bbbbbbbb-1111-2222-3333-444444444444";

  test("a cached rewording is applied at once and nothing is queued for it", () => {
    const sessions = [live(A)];
    const entries = [entry(A, "fix the flaky collector test")];
    const [job] = planTopicJobs([live(A)], entries, {}, "gemma3:12b", stamp);
    expect(job.key).toBe("claude:" + A);
    const cache = { [job.key]: { v: 2, fingerprint: job.fingerprint, model: "gemma3:12b", summary: "Fixing a flaky collector test", checkedAt: stamp } };
    expect(planTopicJobs(sessions, entries, cache, "gemma3:12b", stamp)).toEqual([]);
    expect((sessions[0] as any).topic).toBe("Fixing a flaky collector test");
  });

  test("a different model, new prompts or an old cache version ask again", () => {
    const entries = [entry(A, "fix the flaky collector test")];
    const [job] = planTopicJobs([live(A)], entries, {}, "gemma3:12b", stamp);
    const good = { v: 2, fingerprint: job.fingerprint, model: "gemma3:12b", summary: "Fixing a flaky collector test", checkedAt: stamp };
    expect(planTopicJobs([live(A)], entries, { [job.key]: good }, "qwen3:8b", stamp)).toHaveLength(1);
    expect(planTopicJobs([live(A)], [entry(A, "now profile it")], { [job.key]: good }, "gemma3:12b", stamp)).toHaveLength(1);
    expect(planTopicJobs([live(A)], entries, { [job.key]: { ...good, v: 1 } }, "gemma3:12b", stamp)).toHaveLength(1);
  });

  test("a recent failure backs off, and with no loaded model nothing is planned or changed", () => {
    const entries = [entry(A, "fix the flaky collector test")];
    const [job] = planTopicJobs([live(A)], entries, {}, "gemma3:12b", stamp);
    const failed = { v: 2, fingerprint: job.fingerprint, model: "gemma3:12b", failedAt: stamp - 10_000, checkedAt: stamp - 10_000 };
    expect(planTopicJobs([live(A)], entries, { [job.key]: failed }, "gemma3:12b", stamp)).toEqual([]);
    expect(planTopicJobs([live(A)], entries, { [job.key]: failed }, "gemma3:12b", stamp + 120_000)).toHaveLength(1);
    const sessions = [live(A, { topic: "Local words" })];
    expect(planTopicJobs(sessions, entries, {}, "", stamp)).toEqual([]);
    expect((sessions[0] as any).topic).toBe("Local words");
  });

  test("a session with no recorded prompts is skipped, and one batch is capped at six", () => {
    expect(planTopicJobs([live(A)], [], {}, "gemma3:12b", stamp)).toEqual([]);
    const ids = Array.from({ length: 9 }, (_, i) => "cccccccc-0000-0000-0000-00000000000" + i);
    const sessions = ids.map((id, i) => live(id, { pid: 100 + i }));
    const entries = ids.map(id => entry(id, "work on " + id));
    expect(planTopicJobs(sessions, entries, {}, "gemma3:12b", stamp)).toHaveLength(6);
  });

  test("the job prompt carries the project and the requests, and a hostile cache file cannot smuggle entries in", () => {
    const [job] = planTopicJobs([live(A)], [entry(A, "fix the flaky collector test")], {}, "gemma3:12b", stamp);
    expect(job.prompt).toContain("Project: Infomarchy");
    expect(job.prompt).toContain("- fix the flaky collector test");
    expect(parseTopicCache(null)).toEqual({});
    expect(parseTopicCache("[1,2,3]")).toEqual({});
    expect(parseTopicCache("not json")).toEqual({});
    const cache = parseTopicCache(JSON.stringify({ ok: { v: 2, summary: "x" }, old: { v: 1, summary: "x" }, junk: 5, nul: null }));
    expect(Object.keys(cache)).toEqual(["ok"]);
  });

  test("worker input is bounded and shape-checked", () => {
    const good = { key: "claude:" + A, fingerprint: "123456", model: "gemma3:12b", prompt: "Summarize" };
    expect(parseTopicJobs(JSON.stringify([good]))).toEqual([good]);
    expect(parseTopicJobs("nope")).toEqual([]);
    expect(parseTopicJobs(JSON.stringify({ not: "a list" }))).toEqual([]);
    expect(parseTopicJobs(JSON.stringify([{ ...good, prompt: "x".repeat(6001) }, { ...good, key: "" }, { ...good, model: 7 }, null, "str", { ...good, prompt: "bad\u0007bell" }]))).toEqual([]);
    expect(parseTopicJobs(JSON.stringify(Array.from({ length: 20 }, () => good)))).toHaveLength(6);
  });

  test("a worker is alive only while its lock is fresh and its pid exists", () => {
    const yes = () => true, no = () => false;
    expect(topicWorkerAlive({ pid: 4242, at: stamp - 5_000 }, stamp, yes)).toBe(true);
    expect(topicWorkerAlive({ pid: 4242, at: stamp - 5_000 }, stamp, no)).toBe(false);
    expect(topicWorkerAlive({ pid: 4242, at: stamp - 120_000 }, stamp, yes)).toBe(false);
    expect(topicWorkerAlive({ pid: 1, at: stamp }, stamp, yes)).toBe(false);
    expect(topicWorkerAlive({ pid: "4242", at: "soon" }, stamp, yes)).toBe(false);
    expect(topicWorkerAlive(null, stamp, yes)).toBe(false);
    expect(topicWorkerAlive({ pid: 4242, at: stamp + 600_000 }, stamp, yes)).toBe(false);
  });

  const jobsFor = (n: number) => Array.from({ length: n }, (_, i) => ({ key: "claude:s" + i, fingerprint: "f" + i, model: "m", prompt: "p" + i }));
  const io = (answers: string[], seed: Record<string, any> = {}) => {
    const calls: string[] = [], saves: Record<string, any>[] = [];
    let store: Record<string, any> = { ...seed }, tick = stamp;
    return {
      calls, saves, get store() { return store; },
      generate: async (job: any) => { calls.push(job.key); return answers.shift() ?? ""; },
      load: () => JSON.parse(JSON.stringify(store)),
      save: (cache: Record<string, any>) => { store = cache; saves.push(cache); },
      clock: () => ++tick,
    };
  };

  test("the worker saves after every job so a partial batch still reaches the next poll", async () => {
    const h = io(["Fixing the test", "Profiling the collector"]);
    const result = await runTopicJobs(jobsFor(2), h);
    expect(result).toEqual({ generated: 2, failed: 0, skipped: 0 });
    expect(h.saves).toHaveLength(2);
    expect(h.store["claude:s0"].summary).toBe("Fixing the test");
    expect(h.store["claude:s1"].summary).toBe("Profiling the collector");
    expect(h.store["claude:s1"].v).toBe(2);
  });

  test("the first failure stamps the whole batch failed without asking the model again", async () => {
    const h = io(["", "never asked", "never asked"]);
    const result = await runTopicJobs(jobsFor(3), h);
    expect(result).toEqual({ generated: 0, failed: 3, skipped: 0 });
    expect(h.calls).toEqual(["claude:s0"]);
    for (const key of ["claude:s0", "claude:s1", "claude:s2"]) expect(h.store[key].failedAt).toBeGreaterThan(stamp);
  });

  test("the backoff the worker writes is the one the next poll honours", async () => {
    const entries = [entry(A, "fix the flaky collector test"), entry(B, "profile the collector")];
    const planned = planTopicJobs([live(A), live(B, { pid: 4243 })], entries, {}, "gemma3:12b", stamp);
    expect(planned).toHaveLength(2);
    const h = io([""]);
    await runTopicJobs(planned, h);
    expect(planTopicJobs([live(A), live(B, { pid: 4243 })], entries, h.store, "gemma3:12b", stamp + 10_000)).toEqual([]);
    expect(planTopicJobs([live(A), live(B, { pid: 4243 })], entries, h.store, "gemma3:12b", stamp + 120_000)).toHaveLength(2);
  });

  test("a job another worker already finished is not asked for twice", async () => {
    const seed = { "claude:s0": { v: 2, fingerprint: "f0", model: "m", summary: "Already done", checkedAt: stamp } };
    const h = io(["Fresh"], seed);
    const result = await runTopicJobs(jobsFor(2), h);
    expect(result).toEqual({ generated: 1, failed: 0, skipped: 1 });
    expect(h.calls).toEqual(["claude:s1"]);
    expect(h.store["claude:s0"].summary).toBe("Already done");
  });

  async function fakeOllama(handler: (req: Request) => Response | Promise<Response>) {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
    return { server, host: "http://127.0.0.1:" + server.port };
  }
  async function runWorker(state: string, host: string, jobs: unknown, extraEnv: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "collector.ts"), "--refine-topics"], {
      stdin: "pipe", stdout: "ignore", stderr: "ignore",
      env: { HOME: state, XDG_STATE_HOME: join(state, "xdg"), PATH: process.env.PATH || "", OLLAMA_HOST: host, ...extraEnv },
    });
    proc.stdin.write(JSON.stringify(jobs)); await proc.stdin.end();
    await proc.exited;
    const file = join(state, "xdg", "infomarchy", "topics.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  }

  test("the real worker process turns a model answer into a cache entry and releases its lock", async () => {
    const state = mkdtempSync(join(tmpdir(), "infomarchy-topic-worker-"));
    const seen: any[] = [];
    const { server, host } = await fakeOllama(async req => { seen.push(await req.json()); return Response.json({ response: "\"Profiling the collector.\"\n" }); });
    try {
      const cache = await runWorker(state, host, jobsFor(1));
      expect(cache["claude:s0"].summary).toBe("Profiling the collector");
      expect(seen[0].model).toBe("m");
      expect(seen[0].stream).toBe(false);
      expect(existsSync(join(state, "xdg", "infomarchy", "topics.lock"))).toBe(false);
    } finally { server.stop(true); rmSync(state, { recursive: true, force: true }); }
  });

  test("the real worker refuses a host the operator did not allow, and the off switch", async () => {
    const state = mkdtempSync(join(tmpdir(), "infomarchy-topic-worker-"));
    let hits = 0;
    const { server, host } = await fakeOllama(() => { hits++; return Response.json({ response: "Should not happen" }); });
    try {
      expect(await runWorker(state, host, jobsFor(1), { INFOMARCHY_SKIP_REFINEMENT: "1" })).toBeNull();
      expect(await runWorker(state, "http://203.0.113.9:11434", jobsFor(1))).toBeNull();
      expect(hits).toBe(0);
    } finally { server.stop(true); rmSync(state, { recursive: true, force: true }); }
  });
});

describe("the git probe costs one process for a clean repository", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  test("statusHeadOid reads the commit HEAD points at, and nothing for an empty repository", () => {
    expect(statusHeadOid(`# branch.oid ${sha}\n# branch.head main\n`)).toBe(sha);
    expect(statusHeadOid("# branch.oid (initial)\n# branch.head main\n")).toBe("");
    expect(statusHeadOid("")).toBe("");
    expect(statusHeadOid("1 .M N... 100644 100644 100644 a b # branch.oid " + sha)).toBe("");
  });

  test("a checkout with thousands of changes is counted but only a dozen paths are kept", () => {
    const lines = ["# branch.oid " + sha, "# branch.head main"];
    for (let i = 0; i < 5000; i++) lines.push("? new/file-" + i + ".ts");
    for (let i = 0; i < 300; i++) lines.push("1 .M N... 100644 100644 100644 a b src/changed-" + i + ".ts");
    lines.push("u UU N... 100644 100644 100644 100644 a b c conflict.ts");
    const started = performance.now();
    const state = parseGitStatus(lines.join("\n") + "\n")!;
    const took = performance.now() - started;
    expect(state.dirty).toBe(5301);
    expect(state.untracked).toBe(5000);
    expect(state.conflicts).toBe(1);
    expect(state.files).toHaveLength(12);
    expect(state.files[0]).toBe("new/file-0.ts");
    expect(took).toBeLessThan(500);
  });

  test("the numstat is only needed when a tracked file changed", () => {
    const onlyUntracked = parseGitStatus("# branch.oid " + sha + "\n# branch.head main\n? a.ts\n? b.ts\n")!;
    expect(onlyUntracked.dirty).toBe(onlyUntracked.untracked);
    const tracked = parseGitStatus("# branch.oid " + sha + "\n# branch.head main\n? a.ts\n1 .M N... 100644 100644 100644 a b c.ts\n")!;
    expect(tracked.dirty).toBeGreaterThan(tracked.untracked);
    const clean = parseGitStatus("# branch.oid " + sha + "\n# branch.head main\n")!;
    expect(clean.dirty).toBe(0);
  });

  test("repoRootFromFs finds the nearest .git, resolves symlinks like git does, and stops at the top", () => {
    const base = mkdtempSync(join(tmpdir(), "infomarchy-root-"));
    try {
      const repo = join(base, "repo"), nested = join(repo, "src", "deep"), plain = join(base, "plain"), work = join(base, "worktree");
      mkdirSync(join(repo, ".git"), { recursive: true }); mkdirSync(nested, { recursive: true });
      mkdirSync(plain, { recursive: true }); mkdirSync(work, { recursive: true });
      writeFileSync(join(work, ".git"), "gitdir: /elsewhere/.git/worktrees/w\n");
      const real = (p: string) => require("fs").realpathSync(p);
      expect(repoRootFromFs(repo)).toBe(real(repo));
      expect(repoRootFromFs(nested)).toBe(real(repo));
      expect(repoRootFromFs(work)).toBe(real(work));
      const link = join(base, "link");
      symlinkSync(nested, link);
      expect(repoRootFromFs(link)).toBe(real(repo));
      expect(repoRootFromFs(join(base, "missing"))).toBe("");
      expect(repoRootFromFs(plain, p => p === join("/", ".git") ? false : false)).toBe("");
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test("repoRootFromFs agrees with git on this very checkout", async () => {
    const proc = Bun.spawn(["git", "-C", import.meta.dir, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "ignore" });
    const out = (await new Response(proc.stdout).text()).trim();
    expect(await proc.exited).toBe(0);
    expect(out.length).toBeGreaterThan(0);
    expect(repoRootFromFs(import.meta.dir)).toBe(out);
  });

  test("a cached commit is only trusted when it is the commit asked for and well formed", () => {
    const entry = { hash: sha, short: "0123456", committedAt: 1_800_000_000_000, subject: "fix: something" };
    expect(commitCacheEntry(entry, sha)).toBe(entry);
    expect(commitCacheEntry(entry, "f".repeat(40))).toBeNull();
    expect(commitCacheEntry({ ...entry, committedAt: "soon" }, sha)).toBeNull();
    expect(commitCacheEntry({ ...entry, subject: 5 }, sha)).toBeNull();
    expect(commitCacheEntry(null, sha)).toBeNull();
    expect(commitCacheEntry("x", sha)).toBeNull();
  });
});

describe("the credential prefilter changes nothing but the cost", () => {
  // Deterministic generator: a seeded LCG picks pieces from a vocabulary of
  // every shape each rule in the chain is written for, plus ordinary prose,
  // so the prefilter is held to the full chain on mixed and borderline input.
  // Secret-shaped pieces are assembled from fragments, as the rest of this file
  // does, so a repository scanner never mistakes a fixture for a credential.
  const j = (...parts: string[]) => parts.join("");
  const pieces = [
    "fix the flaky test", "why does it fail", " ", " ", "\n", "   ", ".", ",", ":", "=", "\"", "'", "-", "_", "/", "--",
    j("-----BEGIN", " RSA PRIVATE", " KEY-----"), "MIIEvQIBADANBg", j("-----END", " RSA PRIVATE", " KEY-----"),
    j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0NTY3ODkw", ".", "SflKxwRJSMeK", "KF2QT4fwpM"),
    j("https://user:", "hunter2@example.com/path"), j("postgres://admin:", "s3cr3tpass@db:5432/app"), "http://example.com/x", "ssh://host",
    j("AK", "IA", "IOSFODNN7EXAMPLE"), j("AS", "IA", "IOSFODNN7EXAMPLE"), j("AI", "za", "SyA-1234567890abcdefghijklmnop"), j("xo", "xb-", "123456789012-abcdefghij"),
    j("MY_API_", "TOKEN=abcd1234efgh"), j("DB_PASS", "WORD='longpassword'"), j("SECRET", "_KEY=\"quoted value here\""), j("AWS_ACCESS_", "KEY=AK", "IAxxxxxxxxxxxxxxxx"), j("AUTH_", "HEADER=abcdefgh"), // gitleaks:allow (synthetic fixture, assembled from fragments)
    j("sk", "-proj-", "abcdefghijklmnopqrstu"), j("sk", "-ant-", "abcdefghijklmnop12"), j("sk", "_live_", "abcdefghijklmnop12"), j("SK", "-TEST_", "ABCDEFGHIJKLMNOP"),
    j("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123"), j("github", "_pat_", "11ABCDEFG0abcdefghijkl"),
    j("xa", "i-", "abcdefghijklmnopqrstuv"), j("glp", "at-", "abcdefghijklmnopqrst"), j("h", "f_", "abcdefghijklmnopqrstu"), j("np", "m_", "abcdefghijklmnopqrst"), j("nt", "n_", "abcdefghijklmnopqrstu"), j("cr", "sr_", "abcdefghijklmnopqrstu"),
    "Authorization: Bearer abc.def.ghi", "authorization: basic dXNlcjpwYXNz", "--api-key sk-1234", "--token=abc123", "--password 'a b c'", "--secret xyz", "--access_token=abc",
    "api key: abcd", "API_KEY = zzz", "apikey=1234", j("access token is gh", "p_x"), "auth token: t0k3n", "token: abc", "password: hunter2", "passwd=abc", "secret = shhh", "the token budget", "tokenizer", "keyboard", "author", "authentic",
    "ASK-", "task-list", "flask_", "ghx_notatoken", "hf", "npm install", "sk", "eyJ", "AKIA", "xox", "://",
  ];
  function make(seed: number, count: number): string[] {
    let x = seed >>> 0;
    const next = () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296; };
    return Array.from({ length: count }, () => {
      const n = 1 + Math.floor(next() * 8);
      let out = "";
      for (let i = 0; i < n; i++) out += pieces[Math.floor(next() * pieces.length)];
      return out;
    });
  }

  test("twenty thousand generated strings redact exactly as the full chain does", () => {
    let redacted = 0;
    for (const text of make(20261110, 20000)) {
      const full = redactCredentialsFull(text);
      if (full !== text) redacted++;
      expect(redactCredentials(text)).toBe(full);
    }
    // the generator must actually exercise the rules, or the test proves nothing
    expect(redacted).toBeGreaterThan(5000);
  });

  test("each piece on its own, case-folded and embedded in prose, matches the full chain", () => {
    for (const piece of pieces) for (const text of [piece, piece.toUpperCase(), piece.toLowerCase(), "see " + piece + " here", "x" + piece, piece + "x"])
      expect(redactCredentials(text)).toBe(redactCredentialsFull(text));
  });

  test("plain prose is returned untouched, and non-strings keep their old meaning", () => {
    const prose = "Summarize the failing collector test and propose a fix for the slow poll";
    expect(redactCredentials(prose)).toBe(prose);
    expect(redactCredentials(undefined)).toBe("");
    expect(redactCredentials(null)).toBe("");
    expect(redactCredentials({ a: 1 })).toBe("");
    expect(redactCredentials(0)).toBe("");
    expect(redactCredentials(12345)).toBe("12345");
  });

  test("a prompt hundreds of kilobytes long is cheap when nothing in it looks like a credential", () => {
    const huge = "a perfectly ordinary sentence about code. ".repeat(13000);
    const started = performance.now();
    expect(redactCredentials(huge)).toBe(huge);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("fallback topics say something when no model is available", () => {
  test("a Claude title written like a sentence becomes the topic, a default slug does not", () => {
    const c = (name: string, extra: any = {}) => ({ provider: "claude", name, ...extra });
    expect(sessionTitleTopic(c("Repository list sorting by priority"))).toBe("Repository list sorting by priority");
    expect(sessionTitleTopic(c("Hs-full-larry-plan and CLAUDE.md"))).toBe("Hs-full-larry-plan and CLAUDE.md");
    expect(sessionTitleTopic(c("hypernix-98"))).toBe("");
    expect(sessionTitleTopic(c("ddn-nixfred-com-9d"))).toBe("");
    expect(sessionTitleTopic(c("nas-os-hex-prox-upgrade-os-from-plan-fil"))).toBe("");
    expect(sessionTitleTopic(c("01M44FH4T8YW63W98ZCHT8FR2N"))).toBe("");
    expect(sessionTitleTopic(c(""))).toBe("");
    expect(sessionTitleTopic(c("ab"))).toBe("");
    expect(sessionTitleTopic(c("x ".repeat(100)))).toBe("");
    expect(sessionTitleTopic(c("  Fix   the   flaky\n test  "))).toBe("Fix the flaky test");
  });

  test("only Claude's own registry title is trusted: a bot name or another provider's name is not a topic", () => {
    expect(sessionTitleTopic({ provider: "grokBot", name: "Release Notes Bot" })).toBe("");
    expect(sessionTitleTopic({ provider: "codex", name: "Some Title Here" })).toBe("");
    expect(sessionTitleTopic(null)).toBe("");
    expect(sessionTitleTopic({})).toBe("");
  });

  test("a long title is cut like a generated one: eight words, never markup", () => {
    const topic = sessionTitleTopic({ provider: "claude", name: "**Refactor** the _entire_ settings drawer so every control fits on one screen without scrolling" });
    expect(topic.split(" ").length).toBeLessThanOrEqual(8);
    expect(topic).not.toMatch(/[*_#]/);
    expect(topic.length).toBeLessThanOrEqual(72);
  });

  test("attachSessionTopics prefers the title, and falls back to the prompts without one", () => {
    const A = "aaaaaaaa-1111-2222-3333-444444444444";
    const entries = [{ provider: "claude", session: A, text: "fix the flaky collector test", ts: Date.now() - 1000 }];
    const base = { provider: "claude", pid: 1, session: A, sessionIds: [A], project: "infomarchy", cwd: "/home/u/infomarchy" };
    const titled = attachSessionTopics([{ ...base, name: "Profiling the collector for stalls" }], entries)[0];
    expect(titled.topic).toBe("Profiling the collector for stalls");
    expect(titled.topicAt).toBeGreaterThan(0);
    const slug = attachSessionTopics([{ ...base, name: "infomarchy-50" }], entries)[0];
    expect(slug.topic).toMatch(/^Fixing Infomarchy /);
    const none = attachSessionTopics([{ ...base, name: "Profiling the collector for stalls" }], [])[0];
    expect(none.topic).toBe("Profiling the collector for stalls");
  });

  test("a domain or a version in the directory name no longer becomes the project label", () => {
    expect(projectNameSegment("ddn.nixfred.com")).toBe("ddn");
    expect(projectNameSegment("flox.dev")).toBe("flox");
    expect(projectNameSegment("nixfredos.com")).toBe("nixfredos");
    expect(projectNameSegment("lmf4.1")).toBe("lmf4");
    expect(projectNameSegment("ladder.nixfred.com")).toBe("ladder");
    // unchanged: a project suffix and a plain name
    expect(projectNameSegment("power.omarchy")).toBe("omarchy");
    expect(projectNameSegment("nas.os.hex.upgrade.fileshare")).toBe("fileshare");
    expect(projectNameSegment("infomarchy")).toBe("infomarchy");
    expect(projectNameSegment("")).toBe("");
    const A = "bbbbbbbb-1111-2222-3333-444444444444";
    const summary = localSessionSummary({ provider: "claude", session: A, sessionIds: [A], project: "ddn.nixfred.com" }, [{ text: "what questions should the chatbot ask", ts: 1 }]);
    expect(summary).not.toContain("Com");
    expect(summary).toContain("Ddn");
  });
});

describe("the local summary ignores the harness and the filler", () => {
  const A = "cccccccc-1111-2222-3333-444444444444";
  const session = { provider: "claude", session: A, sessionIds: [A], project: "infomarchy" };
  const say = (...texts: string[]) => localSessionSummary(session, texts.map((text, i) => ({ text, ts: 1000 - i })));

  test("slash commands are not topics", () => {
    expect(say("/model fable", "/fast")).toBe("");
    expect(say("/model fable", "profile the collector stalls")).toMatch(/collector|stalls|profile/i);
    expect(say("/model fable", "profile the collector stalls")).not.toMatch(/fable/i);
    expect(say("/compact")).toBe("");
  });

  test("filler and assistant names never become keywords", () => {
    const topic = say("larry can you look at the thing about the watchdog timer for the collector please");
    expect(topic).not.toMatch(/\b(larry|thing|please|look)\b/i);
    expect(topic).toMatch(/watchdog|timer|collector/i);
  });

  test("real work words survive", () => {
    expect(say("fix the scrollbar drag in the recent tasks list")).toMatch(/scrolling|recent|tasks|list|drag/i);
    expect(say("add selectable local model controls")).toMatch(/Building/);
  });
});


describe("Muse token usage", () => {
  const completed = (usage: any, micros = 1_794_281_614_572_054) => ({ payload_type: "runtime.session", recorded_at: micros, payload: { kind: "run", event: { kind: "model_completed", usage } } });
  test("reads model_completed usage and converts microseconds", () => {
    const row = museUsageRow(completed({ input_tokens: 100, output_tokens: 20, reasoning_tokens: 5, cached_tokens: 60 }), "s1");
    expect(row).toMatchObject({ provider: "muse", ts: 1_794_281_614_572, input: 100, output: 20, reasoning: 5, cacheRead: 60, session: "s1" });
  });
  test("ignores every other record, including goal attribution (it would double count)", () => {
    expect(museUsageRow({ payload_type: "runtime.session", recorded_at: 1, payload: { event: { kind: "goal_usage_attribution", usage: { input_tokens: 9 } } } }, "s")).toBeNull();
    expect(museUsageRow({ payload_type: "other", recorded_at: 1, payload: { event: { kind: "model_completed", usage: {} } } }, "s")).toBeNull();
    expect(museUsageRow(completed({ input_tokens: 1 }, 0), "s")).toBeNull();
    expect(museUsageRow(null, "s")).toBeNull();
  });
  test("an all-zero record (the echo provider) shows no Muse row", () => {
    const zero = museUsageRow(completed({ input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 }), "s");
    expect(museUsageFromRows([zero])).toBeNull();
    expect(museUsageFromRows([])).toBeNull();
  });
  test("sums into a card Omarchy would have written, cache outside the burn", () => {
    const at = 1_794_281_614_572_054, stamp = Math.floor(at / 1000) + 1000;
    const rows = [museUsageRow(completed({ input_tokens: 100, output_tokens: 20, reasoning_tokens: 5, cached_tokens: 60 }, at), "a"), museUsageRow(completed({ input_tokens: 10, output_tokens: 1, reasoning_tokens: 0, cached_tokens: 0 }, at), "b")];
    const u = museUsageFromRows(rows, stamp);
    expect(u).toMatchObject({ id: "muse", name: "Muse", ready: true, totalPrompts: 2, totalSessions: 2, todayTotalTokens: 136, limits: [] });
    expect(u.modelUsage.muse).toMatchObject({ inputTokens: 110, outputTokens: 26, cacheReadInputTokens: 60 });
    expect(Object.keys(u.todayTokensByModel)).toEqual(["muse"]);
  });
});

describe("audit regression fixes (E1-02 through E1-15)", () => {
  function writeProcStat(procRoot: string, pid: number, opts: { ppid?: number; utime?: number; stime?: number; cutime?: number; cstime?: number; rssPages?: number; childrenByTid?: Record<number, number[]> }) {
    mkdirSync(join(procRoot, String(pid), "task"), { recursive: true });
    // Fields after ") ": state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime ...
    const fields = [
      "S", opts.ppid ?? 1, pid, pid, 0, -1, 0, 0, 0, 0, 0,
      opts.utime ?? 0, opts.stime ?? 0, opts.cutime ?? 0, opts.cstime ?? 0,
      20, 0, 1, 0, 100,
    ];
    writeFileSync(join(procRoot, String(pid), "stat"), `${pid} (proc) ${fields.join(" ")}\n`);
    writeFileSync(join(procRoot, String(pid), "statm"), `100 ${opts.rssPages ?? 10} 0 0 0 0 0\n`);
    const map = opts.childrenByTid || { [pid]: [] };
    for (const [tid, kids] of Object.entries(map)) {
      const tidDir = join(procRoot, String(pid), "task", String(tid));
      mkdirSync(tidDir, { recursive: true });
      writeFileSync(join(tidDir, "children"), kids.join(" "));
    }
  }

  test("[E1-02] childPids unions children across all /proc/<pid>/task/<tid>/children capped at 256 tids", () => {
    const procRoot = mkdtempSync(join(tmpdir(), "infomarchy-proc-tids-"));
    try {
      const childrenByTid: Record<number, number[]> = {
        100: [],           // main thread forked nothing
        101: [201, 202],   // worker thread 1 forked two children
        102: [202, 203, 0, 1], // duplicate 202 + invalid <=1 PIDs filtered out
      };
      writeProcStat(procRoot, 100, { childrenByTid });
      expect(childPids(100, procRoot).sort((a, b) => a - b)).toEqual([201, 202, 203]);

      // Cap at 256 tids while always preserving main thread tid === pid.
      const manyRoot = mkdtempSync(join(tmpdir(), "infomarchy-proc-cap-"));
      try {
        const many: Record<number, number[]> = { 500: [9999] };
        for (let i = 1; i <= 300; i++) many[500 + i] = [1000 + i];
        writeProcStat(manyRoot, 500, { childrenByTid: many });
        const found = childPids(500, manyRoot);
        expect(found).toContain(9999);
        expect(found.length).toBe(256);
      } finally { rmSync(manyRoot, { recursive: true, force: true }); }
    } finally { rmSync(procRoot, { recursive: true, force: true }); }
  });

  test("[E1-09] processTreeSample includes cutime + cstime and stays monotonic across child exit/reap", () => {
    const procRoot = mkdtempSync(join(tmpdir(), "infomarchy-proc-ticks-"));
    try {
      writeProcStat(procRoot, 100, { utime: 50, stime: 10, cutime: 0, cstime: 0, childrenByTid: { 100: [200] } });
      writeProcStat(procRoot, 200, { ppid: 100, utime: 300, stime: 40, cutime: 0, cstime: 0, childrenByTid: { 200: [] } });
      const before = processTreeSample(100, procRoot);
      expect(before.ticks).toBe(400);
      expect(before.pids.sort((a, b) => a - b)).toEqual([100, 200]);

      // Child runs 20 more user ticks and 5 more sys ticks, exits, and is reaped into parent's cutime/cstime.
      rmSync(join(procRoot, "200"), { recursive: true, force: true });
      writeProcStat(procRoot, 100, { utime: 55, stime: 12, cutime: 320, cstime: 45, childrenByTid: { 100: [] } });
      const after = processTreeSample(100, procRoot);
      expect(after.ticks).toBe(432);
      expect(after.ticks).toBeGreaterThanOrEqual(before.ticks);
    } finally { rmSync(procRoot, { recursive: true, force: true }); }
  });

  test("[E1-03] topic worker atomic claim uses live clock and tolerates fresh lock from overlapping poll", () => {
    const dir = mkdtempSync(join(tmpdir(), "infomarchy-topic-lock-"));
    try {
      let clockNow = 50_000_000;
      const alive = (lock: any, stamp: number) => topicWorkerAlive(lock, stamp, () => true);
      const first = claimWorkerLock(dir, "topics.lock", alive, () => clockNow);
      expect(first.claimed).toBe(true);
      expect(topicWorkerAlive({ pid: 0, at: clockNow }, clockNow + 1000, () => false)).toBe(true);
      expect(topicWorkerAlive({ pid: null, at: clockNow }, clockNow + 1000, () => false)).toBe(false);
      // Second overlapping poll sees live claim at clockNow + 2000.
      clockNow += 2_000;
      expect(claimWorkerLock(dir, "topics.lock", alive, () => clockNow).claimed).toBe(false);
      first.release();
      expect(existsSync(join(dir, "topics.lock"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("[E1-04] estimateValue uses base rates on cumulative >200k token totals for claude-sonnet-4-5", () => {
    const table = loadPricing();
    const rate = rateForModel("claude-sonnet-4-5", table)!;
    expect(rate.input_cost_per_token_above_200k_tokens).toBeGreaterThan(rate.input_cost_per_token);
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadInputTokens: 2_000_000,
      cacheCreationInputTokens: 400_000,
    };
    const expected =
      usage.inputTokens * rate.input_cost_per_token +
      usage.outputTokens * rate.output_cost_per_token +
      usage.cacheReadInputTokens * rate.cache_read_input_token_cost +
      usage.cacheCreationInputTokens * rate.cache_creation_input_token_cost;
    expect(estimateValue(usage, rate)).toBeCloseTo(expected, 6);
  });

  test("[E1-06] rateForModel resolves provider-prefixed OpenCode keys to pricing.json entries", () => {
    const table = loadPricing();
    expect(rateForModel("anthropic/claude-opus-4-6", table)).toEqual(table["claude-opus-4-6"]);
    expect(rateForModel("openai/gpt-5.4", table)).toEqual(table["gpt-5.4"]);
    expect(rateForModel("google/gemini-2.5-pro", table)).toEqual(table["gemini/gemini-2.5-pro"]);
  });

  test("[E1-05] single-day OpenCode and Grok usage with heavy cacheRead reports value.today === value.lifetime", async () => {
    const stamp = Date.now();
    // OpenCode single-day with cacheRead = 1_000_000 on a priced model.
    const oc = opencodeUsageFromRows([{
      provider: "anthropic", model: "claude-opus-4-6", ts: stamp, session: "ses_cache001",
      input: 10_000, output: 2_000, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 5_000,
    }], stamp);
    const ocNorm = normalizeUsage(oc, stamp);
    expect(ocNorm.todayTotalTokens).toBe(17_000); // burn unchanged
    expect(ocNorm.value.lifetime).toBeGreaterThan(0);
    expect(ocNorm.value.today).toBeCloseTo(ocNorm.value.lifetime, 6);

    // Grok single-day via real collector run (cold pass + cached second pass reading prev-bg.json).
    const root = mkdtempSync(join(tmpdir(), "infomarchy-grok-value-"));
    try {
      const sid = "01a0cafe-0000-7000-8000-000000000099";
      const dir = join(root, ".grok", "sessions", "proj", sid);
      mkdirSync(dir, { recursive: true });
      const dayStart = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
      const ts = Math.min(dayStart + 5000, Date.now());
      writeFileSync(join(dir, "updates.jsonl"), grokTurnLine(sid, "p-cache", ts, {
        "claude-opus-4-6": { input: 1_010_000, cached: 1_000_000, output: 2_000 },
      }) + "\n");
      const runOnce = async () => {
        const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
          env: { TZ: "UTC", HOME: root, USER: "tester", GROK_HOME: join(root, ".grok"), XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
          stdout: "pipe", stderr: "pipe",
        });
        const snap = decodeFrames(await new Response(proc.stdout).text());
        expect(await proc.exited).toBe(0);
        return snap.ai.usage.grok;
      };
      const first = await runOnce();
      expect(first.todayTotalTokens).toBe(12_000);
      expect(first.value.lifetime).toBeGreaterThan(0);
      expect(first.value.today).toBeCloseTo(first.value.lifetime, 6);
      const second = await runOnce();
      expect(second.value.today).toBeCloseTo(second.value.lifetime, 6);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("[E1-07] providerOf, hermesIsGateway, and agentProviderOf handle wrapped and Hermes service argv forms", () => {
    expect(providerOf(["node", "/path/claude.js", "daemon", "run"])).toBeNull();
    expect(providerOf(["env", "ollama", "run", "qwen3"])).toBe("ollama");
    expect(providerOf(["env", "ollama", "runner", "--model", "qwen3"])).toBe("ollama");
    expect(providerOf(["env", "ollama", "serve"])).toBeNull();
    expect(providerOf(["hermes", "gateway"])).toBeNull();
    expect(providerOf(["python3", "/home/u/.hermes/bin/hermes", "serve"])).toBeNull();
    expect(providerOf(["python3", "-m", "hermes_cli.main", "--debug", "gateway"])).toBeNull();

    // hermesIsGateway recognizes direct and -m gateway forms too.
    expect(hermesIsGateway(["hermes", "gateway"])).toBe(true);
    expect(hermesIsGateway(["python3", "-m", "hermes_cli.main", "--debug", "gateway"])).toBe(true);
    expect(hermesIsGateway(["python3", "/home/u/.hermes/bin/hermes", "gateway", "run"])).toBe(true);
    expect(hermesIsGateway(["python3", "/home/u/.hermes/bin/hermes", "serve"])).toBe(false);
    expect(hermesIsGateway(["cat", "/tmp/hermes", "gateway"])).toBe(false);

    // Ancestor deduplication predicate covers lease-matched Hermes serve and active-chat gateway parents.
    const leases = new Map([[700, "agent:main:local:dm:local-0123456789abcdef"]]);
    expect(agentProviderOf(700, ["python3", "/home/u/.hermes/bin/hermes", "serve"], leases, false)).toBe("hermes");
    expect(agentProviderOf(701, ["hermes", "gateway"], new Map(), true)).toBe("hermes");
    expect(agentProviderOf(701, ["hermes", "gateway"], new Map(), false)).toBeNull();
  });

  test("[E1-08] kimiHistory filters synthetic < and / messages before counting and orders wire.jsonl newest-first", async () => {
    const root = mkdtempSync(join(tmpdir(), "infomarchy-kimi-"));
    try {
      const base = join(root, ".kimi-code");
      const oldSid = "11111111-1111-4111-8111-111111111111";
      const newSid = "22222222-2222-4222-8222-222222222222";
      const oldDir = join(base, "sessions", "aaa-old", oldSid, "agents", "main");
      const newDir = join(base, "sessions", "zzz-new", newSid, "agents", "main");
      mkdirSync(oldDir, { recursive: true });
      mkdirSync(newDir, { recursive: true });
      const nowMs = Date.now();
      writeFileSync(join(base, "session_index.jsonl"), JSON.stringify({ sessionId: newSid, workDir: "/tmp/kimi-proj" }) + "\n");
      const oldLines = Array.from({ length: 260 }, (_, i) => JSON.stringify({
        type: "context.append_message", time: nowMs - 3600_000 - i * 1000,
        message: { role: "user", content: [{ type: "text", text: i % 2 === 0 ? "<system-reminder>keep going</system-reminder>" : "/help" }] },
      }));
      const oldWire = join(oldDir, "wire.jsonl");
      const newWire = join(newDir, "wire.jsonl");
      writeFileSync(oldWire, oldLines.join("\n") + "\n");
      const olderDate = new Date(nowMs - 7200_000);
      utimesSync(oldWire, olderDate, olderDate);
      writeFileSync(newWire, JSON.stringify({
        type: "context.append_message", time: nowMs - 1000,
        message: { role: "user", content: [{ type: "text", text: "fix kimi history ordering" }] },
      }) + "\n");

      const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
        env: { HOME: root, USER: "tester", XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const snap = decodeFrames(await new Response(proc.stdout).text());
      expect(await proc.exited).toBe(0);
      expect(snap.ai.providers.kimi).toEqual({ present: true, prompts: 1 });
      expect(snap.ai.counts.kimi.today).toBe(1);
      const kimiRows = snap.ai.recent.filter((r: any) => r.provider === "kimi");
      expect(kimiRows).toHaveLength(1);
      expect(kimiRows[0]).toMatchObject({ session: newSid, project: "/tmp/kimi-proj", text: "fix kimi history ordering" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("[E1-10] ANSI control chars round-trip through planTopicJobs -> parseTopicJobs and worker cleans lock on early exit", async () => {
    const sid = "aaaaaaaa-1111-2222-3333-444444444444";
    const session = { provider: "claude", pid: 42, session: sid, sessionIds: [sid], project: "infomarchy" };
    const recent = [{ provider: "claude", session: sid, ts: 1_800_000_000_000, text: "\x1b[31merror\x1b[0m in build" }];
    expect(safePrompt("\x1b[31merror\x1b[0m in build")).toBe("[31merror[0m in build");
    const jobs = planTopicJobs([session], recent, {}, "gemma3:12b", 1_800_000_001_000);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].prompt).not.toContain("\x1b");
    const parsed = parseTopicJobs(JSON.stringify(jobs));
    expect(parsed).toEqual(jobs);

    // Early return on empty jobs in --refine-topics must still remove its own topics.lock.
    const state = mkdtempSync(join(tmpdir(), "infomarchy-topic-early-"));
    try {
      const stateDir = join(state, "xdg", "infomarchy");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "collector.ts"), "--refine-topics"], {
        stdin: "pipe", stdout: "ignore", stderr: "ignore",
        env: { HOME: state, XDG_STATE_HOME: join(state, "xdg"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9" },
      });
      const lockPath = join(stateDir, "topics.lock");
      writeFileSync(lockPath, JSON.stringify({ pid: proc.pid, at: Date.now() }));
      proc.stdin.write("[]");
      await proc.stdin.end();
      expect(await proc.exited).toBe(0);
      expect(existsSync(lockPath)).toBe(false);
    } finally { rmSync(state, { recursive: true, force: true }); }
  });

  test("[E1-11] background hosts strip inherited mux hosts before window lookup and Orca handles are reachable", () => {
    const claudeHosts = applyBackgroundHosts(
      [
        { kind: "orca", label: "Orca", handle: "tab-1" },
        { kind: "herdr", label: "Herdr w1", workspaceId: "w1" },
        { kind: "boomux", label: "Boomux s1", shellId: "shell-12345678" },
        { kind: "tmux", label: "tmux" },
      ],
      { registered: { pid: 10, sessionId: "aaaaaaaa-1111-2222-3333-444444444444", jobId: "2f866b35", kind: "background", name: "bg", status: "idle", state: "", cwd: "/tmp" } },
    );
    expect(claudeHosts.map(h => h.kind)).toEqual(["tmux", "background"]);
    expect(claudeHosts.find(h => h.kind === "background")?.attachId).toBe("2f866b35");

    const cursorHosts = applyBackgroundHosts(
      [{ kind: "herdr", label: "Herdr w1", paneId: "w1:p1" }, { kind: "orca", label: "Orca", handle: "tab-2" }],
      { isCursorWorker: true },
    );
    expect(cursorHosts.map(h => h.kind)).toEqual(["background"]);

    // Non-background interactive session keeps its mux host intact.
    const interactiveHosts = applyBackgroundHosts(
      [{ kind: "orca", label: "Orca", handle: "tab-3" }],
      { registered: { pid: 11, sessionId: "", jobId: "", kind: "interactive", name: "", status: "idle", state: "", cwd: "/tmp" } },
    );
    expect(interactiveHosts.map(h => h.kind)).toEqual(["orca"]);

    // Orca with a handle is attachable (never marked stale); Orca without handle is unreachable.
    const old = Date.now() - STALE_AFTER_MS - 3600_000;
    const orcaLive = sessionStaleness({ hosts: [{ kind: "orca", label: "Orca", handle: "tab-42" }], topicAt: old });
    expect(orcaLive.unattended).toBe(false);
    expect(orcaLive.stale).toBe(false);
    const orcaBare = sessionStaleness({ hosts: [{ kind: "orca", label: "Orca" }], topicAt: old });
    expect(orcaBare.unattended).toBe(true);
    expect(orcaBare.stale).toBe(true);
  });

  test("[E1-12] --fleet-sessions spawns zero git, gh, or nvidia-smi processes and avoids false stale flags", async () => {
    const base = mkdtempSync(join(tmpdir(), "infomarchy-fleet-light-"));
    const sleepBin = Bun.which("sleep") || "/usr/bin/sleep";
    let agentPid = 0;
    try {
      const home = join(base, "home"), repo = join(base, "repo"), shim = join(base, "shim"), state = join(home, "state");
      const log = join(base, "calls.log");
      mkdirSync(home, { recursive: true }); mkdirSync(repo, { recursive: true }); mkdirSync(shim, { recursive: true });
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      for (const bin of ["git", "gh", "nvidia-smi"]) {
        writeFileSync(join(shim, bin), `#!/bin/sh\necho "${bin} $*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
      }
      symlinkSync(sleepBin, join(base, "claude"));
      const launched = Bun.spawnSync(["sh", "-c", '"$1" 300 >/dev/null 2>&1 </dev/null & echo $!', "sh", join(base, "claude")], { cwd: repo, stdout: "pipe", stderr: "ignore" });
      agentPid = Number(launched.stdout.toString().trim());
      expect(agentPid).toBeGreaterThan(1);

      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "collector.ts"), "--fleet-sessions"], {
        env: { HOME: home, USER: "tester", XDG_STATE_HOME: state, PATH: `${shim}:${process.env.PATH || ""}` },
        stdout: "pipe", stderr: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      const payload = JSON.parse(out);
      expect(payload.v).toBe(1);
      const found = payload.sessions.find((s: any) => s.pid === agentPid);
      expect(found).toBeTruthy();
      expect(found.stale).toBe(false);
      expect(existsSync(log)).toBe(false);
      expect(existsSync(join(state, "infomarchy", "git-refresh.lock"))).toBe(false);

      // Direct check: skipStale keeps unattended old sessions from falsely reporting stale when topicAt was skipped.
      const old = Date.now() - STALE_AFTER_MS - 3600_000;
      expect(sessionStaleness({ startedAt: old, topicAt: 0, hosts: [], window: null, busy: false }, Date.now(), { skipStale: true }).stale).toBe(false);
      const list = [{ startedAt: old, topicAt: 0, hosts: [], window: null, busy: false }] as any[];
      attachStaleness(list, Date.now(), { skipStale: true });
      expect(list[0].stale).toBe(false);
    } finally {
      if (agentPid > 1) try { process.kill(agentPid); } catch {}
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("[E1-13] Hermes colon gateway lease IDs match in linkRecentToLive, attachSessionTopics, planTopicJobs, and inferSessionIdsFromRecent", () => {
    const route = "agent:main:local:dm:local-0123456789abcdef";
    expect(cleanProviderSessionId("hermes", route)).toBe(route);
    expect(cleanProviderSessionId("claude", route)).toBe("");

    const sessions = [{
      provider: "hermes", pid: 704, project: "infomarchy", cwd: "~/infomarchy", startedAt: 1000,
      session: route, sessionIds: [route], window: { address: "0xbeef", workspace: 3 },
    }];
    const recent = [{ provider: "hermes", session: route, project: "~/infomarchy", ts: 2000, text: "investigate gateway routing timeout" }];

    const linked = linkRecentToLive(recent, sessions);
    expect(linked[0].live).toBe(true);
    expect(linked[0].window).toEqual({ address: "0xbeef", workspace: 3 });

    attachSessionTopics(sessions, recent);
    expect((sessions[0] as any).topicAt).toBe(2000);
    expect((sessions[0] as any).topic).toMatch(/gateway|routing|timeout/i);

    const jobs = planTopicJobs(sessions, recent, {}, "gemma3:12b", 3000);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].key).toBe("hermes:" + route);
    expect(parseTopicJobs(JSON.stringify(jobs))).toEqual(jobs);

    // Inference also accepts Hermes colon IDs.
    const inferred = [{ provider: "hermes", cwd: "~/infomarchy", startedAt: 1500, session: "", sessionIds: [] }];
    inferSessionIdsFromRecent(inferred, recent);
    expect(inferred[0].sessionIds).toEqual([route]);
  });

  test("[E1-14] OpenCode rejects 2099 timestamps, invalidates identity on -wal changes, and preserves lifetime total past 7 days", async () => {
    const stamp = Date.UTC(2026, 8, 10, 12);
    expect(opencodeUsageFromRows([{
      provider: "openai", model: "gpt-5.4", ts: Date.UTC(2099, 0, 1), session: "ses_future01",
      input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0,
    }], stamp)).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "infomarchy-opencode-wal-"));
    try {
      const dbPath = join(dir, "opencode.db");
      writeFileSync(dbPath, "sqlite");
      const id0 = sqliteFileIdentity(dbPath);
      expect(id0.length).toBeGreaterThan(0);
      writeFileSync(dbPath + "-wal", "wal-1");
      const id1 = sqliteFileIdentity(dbPath);
      expect(id1).not.toBe(id0);
      writeFileSync(dbPath + "-wal", "wal-1-grown");
      const id2 = sqliteFileIdentity(dbPath);
      expect(id2).not.toBe(id1);

      // Real collector run with WAL mode and old (>7d) prompts verifying counts.opencode.total and WAL cache invalidation.
      const root = join(dir, "home");
      const data = join(root, "data");
      const ocDir = join(data, "opencode");
      mkdirSync(ocDir, { recursive: true });
      const realDb = new Database(join(ocDir, "opencode.db"));
      realDb.exec("PRAGMA journal_mode=WAL;");
      realDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      `);
      const oldTs = Date.now() - 20 * 86_400_000;
      const nowTs = Date.now();
      realDb.query("INSERT INTO session VALUES (?, ?)").run("ses_waltest01", join(root, "proj"));
      realDb.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m_old1", "ses_waltest01", oldTs, JSON.stringify({ role: "user" }));
      realDb.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m_old2", "ses_waltest01", oldTs + 1000, JSON.stringify({ role: "user" }));
      realDb.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m_now1", "ses_waltest01", nowTs, JSON.stringify({ role: "user" }));
      realDb.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p_now1", "m_now1", "ses_waltest01", nowTs, JSON.stringify({ type: "text", text: "fresh prompt" }));

      const runOnce = async () => {
        const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
          env: { HOME: root, USER: "tester", XDG_DATA_HOME: data, XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "", OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_SKIP_EXTERNAL_IP: "1", INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1" },
          stdout: "pipe", stderr: "pipe",
        });
        const snap = decodeFrames(await new Response(proc.stdout).text());
        expect(await proc.exited).toBe(0);
        return snap;
      };

      const snap1 = await runOnce();
      expect(snap1.ai.counts.opencode.today).toBe(1);
      expect(snap1.ai.counts.opencode.total).toBe(3);

      // Insert another prompt while DB stays open in WAL mode (only -wal grows).
      realDb.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m_now2", "ses_waltest01", nowTs + 1000, JSON.stringify({ role: "user" }));
      realDb.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p_now2", "m_now2", "ses_waltest01", nowTs + 1000, JSON.stringify({ type: "text", text: "second prompt" }));
      const snap2 = await runOnce();
      expect(snap2.ai.counts.opencode.total).toBe(4);
      realDb.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("[E1-15] cpu clamp, battery Device skip, backward-clock guards, prepareSnapshot, Codex thread_name redaction, and fleet host filter", async () => {
    // CPU clamping
    expect(cpuPctFromCounters(200, 100, 50, 50)).toBe(0);   // idle delta > total delta -> clamped to 0
    expect(cpuPctFromCounters(40, 100, 50, 50)).toBe(100);  // idle went down -> clamped to 100
    expect(cpuPctFromCounters(75, 100, 50, 50)).toBe(50);
    expect(cpuPctFromCounters(50, 50, 50, 50)).toBeNull();

    // Battery skips scope=Device peripherals
    const psDir = mkdtempSync(join(tmpdir(), "infomarchy-power-"));
    try {
      mkdirSync(join(psDir, "hidpp_battery_0"), { recursive: true });
      writeFileSync(join(psDir, "hidpp_battery_0", "type"), "Battery\n");
      writeFileSync(join(psDir, "hidpp_battery_0", "scope"), "Device\n");
      writeFileSync(join(psDir, "hidpp_battery_0", "capacity"), "35\n");
      writeFileSync(join(psDir, "hidpp_battery_0", "status"), "Discharging\n");
      expect(readBattery(psDir)).toBeNull();

      mkdirSync(join(psDir, "BAT0"), { recursive: true });
      writeFileSync(join(psDir, "BAT0", "type"), "Battery\n");
      writeFileSync(join(psDir, "BAT0", "scope"), "System\n");
      writeFileSync(join(psDir, "BAT0", "capacity"), "88\n");
      writeFileSync(join(psDir, "BAT0", "status"), "Charging\n");
      expect(readBattery(psDir)).toEqual({ name: "BAT0", pct: 88, status: "Charging" });
    } finally { rmSync(psDir, { recursive: true, force: true }); }

    // Backward-clock guards
    expect(topicRetryBlocked({ v: 2, fingerprint: "f", model: "m", failedAt: 5000 }, "f", "m", 4000)).toBe(false);
    expect(grokBillingRefreshDue({ attemptedAt: 5_000_000 }, 4_000_000)).toBe(true);
    // claudeRefreshDue keeps the 1-minute backward slew floor (existing contract) while unblocking large future jumps.
    expect(claudeRefreshDue(10_000_000 + 60_000, 10_000_000, true, "bg")).toBe(false);
    expect(claudeRefreshDue(10_000_000 + 20 * 60_000, 10_000_000, true, "bg")).toBe(true);

    // prepareSnapshot sanitizes strings & matches framed output
    const prepared = prepareSnapshot({ text: "hi\x07there " + "a".repeat(600) });
    expect(prepared.sanitized.text).not.toContain("\x07");
    expect(prepared.sanitized.text.length).toBe(512);
    expect(decodeFrames(frameSnapshot({ text: "hi\x07there " + "a".repeat(600) }))).toEqual(prepared.sanitized);

    // Real collector run: web-snapshot.json is sanitized, Codex thread_name is redacted, removed fleet host is filtered out.
    const root = mkdtempSync(join(tmpdir(), "infomarchy-e1-15-"));
    try {
      const stateDir = join(root, "state", "infomarchy");
      const codexDir = join(root, ".codex");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(join(stateDir, "web.json"), JSON.stringify({ listening: true }));
      writeFileSync(join(stateDir, "fleet.json"), JSON.stringify({
        checkedAt: Date.now(),
        results: [
          { label: "KeepBox", host: "keep-box", ok: true, agents: [{ provider: "claude", pid: 10 }], checkedAt: Date.now(), latencyMs: 5 },
          { label: "GoneBox", host: "gone-box", ok: true, agents: [{ provider: "codex", pid: 20 }], checkedAt: Date.now(), latencyMs: 5 },
        ],
      }));
      writeFileSync(join(codexDir, "session_index.jsonl"), JSON.stringify({
        id: "01a0547b-d5fb-7923-afd8-5e3a8ee3e715",
        thread_name: "deploy\x07 with password: super-secret-thread",
        updated_at: new Date().toISOString(),
      }) + "\n");

      const proc = Bun.spawn([process.execPath, "--preload", OFFLINE_PRELOAD, join(import.meta.dir, "collector.ts")], {
        env: {
          HOME: root, USER: "tester", XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "",
          OLLAMA_HOST: "http://127.0.0.1:9", INFOMARCHY_FLEET_HOSTS: "KeepBox=keep-box",
          INFOMARCHY_SKIP_FLEET_SESSIONS: "1", INFOMARCHY_SKIP_EXTERNAL_IP: "1",
          INFOMARCHY_SKIP_GITHUB: "1", INFOMARCHY_SKIP_GIT_REFRESH: "1", INFOMARCHY_SKIP_CONTAINERS: "1",
        },
        stdout: "pipe", stderr: "pipe",
      });
      const snap = decodeFrames(await new Response(proc.stdout).text());
      expect(await proc.exited).toBe(0);

      // Codex thread_name redacted
      expect(snap.ai.providers.codex.threads[0].name).toBe("deploy  with password: [redacted]");
      expect(JSON.stringify(snap)).not.toContain("super-secret-thread");
      // Removed fleet host filtered out immediately from fresh cache
      expect(snap.ai.fleet.map((r: any) => r.host)).toEqual(["keep-box"]);
      // web-snapshot.json matches sanitized snapshot payload
      const webSnapText = readFileSync(join(stateDir, "web-snapshot.json"), "utf8");
      expect(JSON.parse(webSnapText)).toEqual(snap);
      expect(webSnapText).not.toContain("\x07");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
