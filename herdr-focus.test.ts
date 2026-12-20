import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { herdrFocusRequests, sendHerdrRequests, validHerdrSocket } from "./herdr-focus";

describe("Herdr focus helper", () => {
  test("socket path must be an absolute .sock without whitespace; empty means the default", () => {
    expect(validHerdrSocket("/home/u/.config/herdr/herdr.sock", "/home/u")).toBe("/home/u/.config/herdr/herdr.sock");
    expect(validHerdrSocket("", "/home/u")).toBe("/home/u/.config/herdr/herdr.sock");
    expect(validHerdrSocket("/home/john-doe/.config/herdr/my-session/herdr.sock", "/home/u")).toBe("/home/john-doe/.config/herdr/my-session/herdr.sock");
    expect(validHerdrSocket("/tmp/a\x01b.sock", "/home/u")).toBe("");
    expect(validHerdrSocket("relative.sock", "/home/u")).toBe("");
    expect(validHerdrSocket("/tmp/x.sock; rm -rf", "/home/u")).toBe("");
    expect(validHerdrSocket("/tmp/notasocket", "/home/u")).toBe("");
  });

  test("builds workspace → tab → pane requests only for well-formed ids", () => {
    expect(herdrFocusRequests("wM", "wM:t1", "wM:p1").map(r => [r.method, Object.values(r.params)[0]])).toEqual([
      ["workspace.focus", "wM"], ["tab.focus", "wM:t1"], ["pane.focus", "wM:p1"],
    ]);
    expect(herdrFocusRequests("", "", "wM:p1").map(r => r.method)).toEqual(["pane.focus"]);
    expect(herdrFocusRequests("M", "t1", "p1")).toEqual([]);
    expect(herdrFocusRequests("wM\n", "wM:t1;x", "wM:p1 --flag")).toEqual([]);
  });

  test("sends the requests in order over one connection and counts successful replies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "infomarchy-herdr-test-"));
    const socketPath = join(dir, "herdr.sock");
    const seen: string[] = [];
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        data(socket, chunk) {
          for (const line of new TextDecoder().decode(chunk).split("\n").filter(Boolean)) {
            const request = JSON.parse(line); seen.push(request.method);
            // Third call fails, as Herdr would answer for an unknown pane.
            const reply = request.method === "pane.focus"
              ? { id: request.id, error: { code: "not_found", message: "no such pane" } }
              : { id: request.id, result: { ok: true } };
            socket.write(JSON.stringify(reply) + "\n");
          }
        },
      },
    });
    try {
      const ok = await sendHerdrRequests(socketPath, herdrFocusRequests("wM", "wM:t1", "wM:p9"), 1000);
      expect(seen).toEqual(["workspace.focus", "tab.focus", "pane.focus"]);
      expect(ok).toBe(2);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a dead socket resolves promptly with zero successes instead of hanging", async () => {
    const started = performance.now();
    const ok = await sendHerdrRequests("/nonexistent/herdr.sock", herdrFocusRequests("wM", "", ""), 500);
    expect(ok).toBe(0);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("source uses ASCII escapes instead of literal control bytes", () => {
    const raw = readFileSync(join(import.meta.dir, "herdr-focus.ts"));
    expect(raw.some(byte => byte === 0x00 || byte === 0x1f || byte === 0x7f)).toBe(false);
  });

  test("a silent unix socket closes the client connection on timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "infomarchy-herdr-timeout-"));
    const socketPath = join(dir, "silent.sock");
    let opened = false;
    let resolveClosed: () => void = () => {};
    const closed = new Promise<boolean>(resolve => { resolveClosed = () => resolve(true); });
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        open() { opened = true; },
        data() { /* intentionally silent */ },
        close() { resolveClosed(); },
      },
    });
    try {
      const started = performance.now();
      const ok = await sendHerdrRequests(socketPath, herdrFocusRequests("wM", "", ""), 100);
      expect(ok).toBe(0);
      expect(opened).toBe(true);
      expect(performance.now() - started).toBeLessThan(1500);
      const closedPromptly = await Promise.race([closed, Bun.sleep(1000).then(() => false)]);
      expect(closedPromptly).toBe(true);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a herdr session is reachable even when its client window is not", () => {
  const collector = readFileSync(join(import.meta.dir, "collector.ts"), "utf8");
  const model = readFileSync(join(import.meta.dir, "InfoModel.qml"), "utf8");

  test("remote clicks focus over SSH and keep clipboard access on the desktop", () => {
    const source = model.match(/function focusSession\(session\)[\s\S]*?\n  \}/)![0];
    const calls: string[][] = [];
    const root = { remoteSource: true, sourceAlias: "dev.local", snap: { service: { failures: 0, success: Date.now() } } };
    const focus = Function("root", "Quickshell", `return (${source})`)(root, { execDetached: (argv: string[]) => calls.push(argv) });
    const host = { kind: "herdr", workspaceId: "wA", tabId: "wA:t2", paneId: "wA:p3" };
    expect(focus({ hosts: [host] })).toBe(true);
    expect(focus({ hosts: [{ ...host, paneId: "wB:p3" }] })).toBe(false);
    expect(focus({ hosts: [{ ...host, tabId: "wA:t2;echo" }] })).toBe(false);
    root.sourceAlias = "-oProxyCommand=bad";
    expect(focus({ hosts: [host] })).toBe(false);
    root.sourceAlias = "dev.local";
    root.snap.service.failures++;
    expect(focus({ hosts: [host] })).toBe(false);
    expect(calls).toHaveLength(1);
    const argv = calls[0];
    expect(argv.slice(0, 5)).toEqual(["uwsm-app", "--", "xdg-terminal-exec", "sh", "-c"]);
    const [launch, label, alias, jump, legacy] = argv.slice(5);
    expect(alias).toBe("dev.local");
    expect(jump).toEndWith('bun herdr-focus.ts "" wA wA:t2 wA:p3');
    expect(legacy).toBe(jump + ' && cd "$HOME" && exec herdr');
    expect(Bun.spawnSync(["sh", "-n", "-c", launch]).exitCode).toBe(0);

    // Exercise the launcher without opening a terminal or contacting the network.
    const run = (help: string, status: number) => {
      const stubs = [
        'herdr() { echo "$HELP"; }',
        'ssh() { echo "focus $*"; return "$STATUS"; }',
        'function exec { echo "attach $*"; exit 0; }',
      ].join("\n");
      const result = Bun.spawnSync(["bash", "--noprofile", "--norc", "-c", stubs + "\n" + launch, label, alias, jump, legacy],
        { env: { HOME: "/nonexistent", PATH: "/usr/bin:/bin", HELP: help, STATUS: String(status) } });
      return [result.exitCode, result.stdout.toString().trim()];
    };
    const ssh = "-oBatchMode=yes -oStrictHostKeyChecking=yes";
    const focusLine = `focus ${ssh} -nT -- dev.local ${jump}`;
    expect(run("--remote-keybindings", 0)).toEqual([0, focusLine + "\nattach herdr --remote dev.local --remote-keybindings server"]);
    expect(run("--remote-keybindings", 7)).toEqual([7, focusLine]);
    expect(run("old client", 0)).toEqual([0, `attach ssh ${ssh} -t -- dev.local ${legacy}`]);
  });

  test("an unset client socket means the default socket, not 'no match'", () => {
    // Measured on gus: the agent's environment carried the explicit default
    // path while the herdr CLIENT processes carried no HERDR_SOCKET_PATH at
    // all. Comparing raw strings meant "" never equalled the default, so no
    // window resolved, the card read "no client window found", and the click
    // did nothing. Both sides are normalised now.
    expect(collector).toContain("export function herdrSocketOrDefault");
    const resolver = collector.match(/export function herdrWindowFor[\s\S]*?\n\}/)![0];
    expect(resolver).toContain("herdrSocketOrDefault(host.socket, fallback)");
    expect(resolver).toContain("herdrSocketOrDefault(client.socket, fallback)");
    expect(resolver).not.toContain("if (!socket) return null");
  });

  test("the no-window click path tries herdr before giving up", () => {
    const focus = model.match(/function focusSession\(session\)[\s\S]*?\n  \}/)![0];
    const noWindow = focus.slice(0, focus.indexOf("focusWindow(item.window.address)"));
    expect(noWindow).toContain('host.kind === "herdr"');
    expect(noWindow).toContain("focusHerdrPane(herdr)");
    // Orca stays first: its agents never have a window of their own.
    expect(noWindow.indexOf('host.kind === "orca"')).toBeLessThan(noWindow.indexOf('host.kind === "herdr"'));
  });
});
