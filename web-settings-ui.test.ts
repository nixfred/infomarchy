import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const settings = readFileSync(join(import.meta.dir, "InfoSettings.qml"), "utf8");
const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
const service = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");

describe("web mode desk controls", () => {
  test("privacy loads only from a saved literal true", () => {
    expect(settings).toContain("privacyMode = !!(parsed && parsed.privacyMode === true)");
  });

  test("the strip and IPC expose WEB and SETTINGS", () => {
    expect(service).toContain("function toggleWeb(): void { dashboardSettings.toggleWebChecked() }");
    expect(view).toContain('text: view.settings.webEnabled ? (view.settings.webReady ? "WEB ON" : (view.settings.webStarting ? "WEB …" : "WEB FAILED")) : "WEB"');
    expect(view).toContain('text: "SETTINGS"');
    expect(view).not.toContain("PHONE");
    expect(view).toContain("SettingsBody");
    expect(view).not.toContain("visible: view.keyboardAvailable && view.settings.webEnabled && !!view.settings.webUrl");
  });

  test("settings read web status and per-section web visibility", () => {
    expect(settings).toContain('command: ["bun", root.webServerPath, "status"]');
    expect(settings).toContain("function refreshWebStatus()");
    expect(settings).toContain("function webSectionEnabled(id)");
  });
});

describe("WEB turns on only through the setup gate", () => {
  test("the strip chip opens SETTINGS when off and IPC uses the checked path", () => {
    const chip = view.slice(view.indexOf('text: view.settings.webEnabled ? (view.settings.webReady ? "WEB ON"'));
    const click = chip.slice(0, chip.indexOf("\n        }"));
    expect(click).toContain("if (view.settings.webEnabled) view.settings.setWebEnabled(false); else view.settingsOpen = true");
    expect(click).not.toContain("toggleWebEnabled");
    expect(service).not.toContain("toggleWebEnabled");
  });

  const cases = [
    { name: "no mode", saved: {}, check: { ok: true }, on: false, message: "Choose an access mode" },
    { name: "tailscale failing", saved: { webAccessMode: "tailscale" }, check: { ok: false, message: "Install Tailscale first." }, on: false, message: "Install Tailscale first." },
    { name: "manual failing", saved: { webAccessMode: "manual" }, check: { ok: false, message: "Certificate fingerprint does not match." }, on: false, message: "fingerprint" },
    { name: "tailscale passing", saved: { webAccessMode: "tailscale" }, check: { ok: true, message: "" }, on: true, message: "" },
  ];
  for (const c of cases) test.skipIf(!existsSync("/usr/bin/quickshell"))("actual QML IPC enable: " + c.name, async () => {
    const dir = mkdtempSync(join(tmpdir(), "infomarchy-webgate-"));
    try {
      mkdirSync(join(dir, "infomarchy"));
      writeFileSync(join(dir, "infomarchy/dashboard.json"), JSON.stringify({ privacyMode: false, webEnabled: false, ...c.saved }));
      writeFileSync(join(dir, "InfoSettings.qml"), settings);
      symlinkSync(join(import.meta.dir, "dashboard-state.ts"), join(dir, "dashboard-state.ts"));
      writeFileSync(join(dir, "web-server.ts"), 'console.log(JSON.stringify({ok:true,running:true,ready:false}));');
      for (const helper of ["web-tailscale.ts", "web-manual.ts"]) writeFileSync(join(dir, helper), `console.log(${JSON.stringify(JSON.stringify(c.check))});`);
      writeFileSync(join(dir, "shell.qml"), `import QtQuick\nimport Quickshell\nShellRoot { InfoSettings {id:s} Timer {property int stage:0;interval:50;running:true;repeat:true;onTriggered:{
        if(stage===0 && s.ready) {stage=1;s.toggleWebChecked()}
        else if(stage>=1 && stage<40) stage++
        else if(stage===40) {console.log("RESULT " + JSON.stringify({on:s.webEnabled,message:s.webStatusText}));Qt.quit()}
      }} }`);
      const p = Bun.spawn(["/usr/bin/quickshell", "--no-color", "-p", dir], { env: { ...process.env, XDG_STATE_HOME: dir, QT_QPA_PLATFORM: "offscreen" }, stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => p.kill("SIGKILL"), 8000);
      try {
        const output = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join("\n");
        expect(await p.exited).toBe(0);
        const line = output.split("\n").find(l => l.includes("RESULT {"));
        expect(line).toBeTruthy();
        const result = JSON.parse(line!.slice(line!.indexOf("RESULT ") + 7));
        expect(result.on).toBe(c.on);
        if (c.message) expect(result.message).toContain(c.message);
        const disk = JSON.parse(readFileSync(join(dir, "infomarchy/dashboard.json"), "utf8"));
        expect(disk.webEnabled === true).toBe(c.on);
      } finally { clearTimeout(timer); p.kill("SIGKILL"); await p.exited; }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 12000);
});

test("desk helpers run bun from PATH like the rest of the plugin", () => {
  // A hard-coded /usr/bin/bun stops every settings save where Bun lives in
  // ~/.bun/bin or under mise, while the collector keeps working.
  for (const name of ["InfoSettings.qml", "SettingsBody.qml", "Infomarchy.qml", "InfoView.qml"]) {
    expect(readFileSync(join(import.meta.dir, name), "utf8")).not.toContain("/usr/bin/bun");
  }
  expect(settings).toContain('command: ["bun", Qt.resolvedUrl("dashboard-state.ts")');
});

test("only sections the browser renders get a WEB toggle", async () => {
  const { WEB_SECTION_IDS } = await import("./web-page");
  const ids = JSON.parse(settings.match(/readonly property var webSectionIds: (\[[^\]]*\])/)![1]);
  expect(ids).toEqual([...WEB_SECTION_IDS]);
  const body = readFileSync(join(import.meta.dir, "SettingsBody.qml"), "utf8");
  expect(body).toContain("readonly property bool webable: root.settings.webSectionIds.indexOf(modelData.id) >= 0");
  expect(body).toContain('text: !sectionRow.webable ? "WEB n/a"');
  const source = settings.match(/function webSectionEnabled\([\s\S]*?\n  \}/)![0];
  const enabled = Function("webSectionIds", "webSections", "sectionEnabled", `return (${source})`)(ids, {}, () => true);
  for (const id of ["apps", "containers", "fleet", "gitea", "media"]) expect(enabled(id)).toBe(false);
  expect(enabled("usage")).toBe(true);
});

describe("Manual HTTPS form validation and verification gate (E4-07)", () => {
  const body = readFileSync(join(import.meta.dir, "SettingsBody.qml"), "utf8");
  const isPrivateSrc = body.match(/function isPrivateIpv4\(value\) \{[\s\S]*?\n  \}/)![0];
  const validateSrc = body.match(/function validateManualDraft\(draft\) \{[\s\S]*?\n  \}/)![0];
  const validateManualDraft = Function(`${isPrivateSrc}\n${validateSrc}\nreturn validateManualDraft`)();
  const valid = {
    hostname: "  Desk.Home.Arpa  ",
    bind: " 127.0.0.1 ",
    port: " 8789 ",
    certPath: " /etc/infomarchy/chain.pem ",
    keyPath: " /etc/infomarchy/server.key ",
    fingerprint: " " + Array.from({ length: 32 }, () => "AB").join(":") + " ",
  };

  test("trims and accepts valid Manual HTTPS config, and rejects invalid inputs without saving", () => {
    const ok = validateManualDraft(valid);
    expect(ok.ok).toBe(true);
    expect(ok.config).toEqual({
      hostname: "desk.home.arpa",
      bind: "127.0.0.1",
      port: 8789,
      certPath: "/etc/infomarchy/chain.pem",
      keyPath: "/etc/infomarchy/server.key",
      fingerprint: "ab".repeat(32),
    });
    expect(validateManualDraft({ ...valid, hostname: "192.168.1.50" }).ok).toBe(true);
    for (const bad of [
      { ...valid, hostname: "" },
      { ...valid, hostname: "8.8.8.8" },
      { ...valid, hostname: "https://desk.home.arpa" },
      { ...valid, bind: "0.0.0.0" },
      { ...valid, bind: "8.8.8.8" },
      { ...valid, port: "443" },
      { ...valid, port: "65536" },
      { ...valid, port: "8789.5" },
      { ...valid, certPath: "relative.pem" },
      { ...valid, keyPath: "/etc/../server.key" },
      { ...valid, fingerprint: "deadbeef" },
    ]) {
      expect(validateManualDraft(bad).ok).toBe(false);
    }
    // Invalid input must leave manualDirty untouched and never call setManualHttps.
    const saveSrc = body.match(/function saveManual\(\) \{[\s\S]*?\n  \}/)![0];
    expect(saveSrc).toContain("if (!checked.ok)");
    expect(saveSrc.indexOf("if (!checked.ok)")).toBeLessThan(saveSrc.indexOf("settings.setManualHttps"));
  });

  test("Manual HTTPS CONFIGURE & ENABLE requires manualVerified and routes through toggleWebChecked", () => {
    expect(body).toContain("property bool manualVerified: false");
    expect(body).toContain('root.settings.webAccessMode === "manual" ? (!root.manualDirty && root.manualVerified) : root.tailReady');
    expect(body).toContain("onClicked: root.settings.toggleWebChecked()");
    expect(body).not.toContain("toggleWebEnabled()");
    // manualCheck falls back when stdout emits no JSON.
    const checkBlock = body.slice(body.indexOf("id: manualCheck"), body.indexOf("function plain("));
    expect(checkBlock).toContain("onExited: function(code)");
    expect(checkBlock).toContain("if (!manualCheck.responded)");
  });
});

describe("web helper process isolation and error handling (E4-18)", () => {
  const body = readFileSync(join(import.meta.dir, "SettingsBody.qml"), "utf8");

  test("setWebCidrs uses its own webCidrsProc instead of reusing webDisable", () => {
    expect(service).toContain("id: webCidrsProc");
    const fn = service.match(/function setWebCidrs\(v: string\): void \{[\s\S]*?\n    \}/)![0];
    expect(fn).toContain("webCidrsProc");
    expect(fn).not.toContain("webDisable");
  });

  test("token and CIDR actions inspect exit code and stdout JSON and preserve drafts on failure", () => {
    const finishSrc = body.match(/function finishAction\(result, exitCode, fallbackError\) \{[\s\S]*?\n  \}/)![0];
    const box = { statusText: "", plain: (s: unknown) => String(s || "") };
    const finish = Function("root", `return (${finishSrc})`)(box);
    expect(finish({ ok: true }, 0, "Failed")).toBe(true);
    expect(box.statusText).toBe("");
    expect(finish({ ok: false, reason: "last-token" }, 1, "Could not revoke")).toBe(false);
    expect(box.statusText).toBe("Could not revoke (last-token).");
    expect(finish(null, 1, "Could not add CIDR")).toBe(false);
    expect(box.statusText).toBe("Could not add CIDR.");
    for (const id of ["addTokenProc", "revokeProc", "addCidrProc", "dropCidrProc"]) {
      const idx = body.indexOf(`id: ${id}`);
      const block = body.slice(idx, body.indexOf("\n  }", idx) + 4);
      expect(block, id).toContain("stdout: SplitParser");
      expect(block, id).toContain("root.finishAction(");
    }
  });
});
