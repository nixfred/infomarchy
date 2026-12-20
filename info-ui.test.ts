import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

const settings = readFileSync(join(import.meta.dir, "InfoSettings.qml"), "utf8");
const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
const overlay = readFileSync(join(import.meta.dir, "Overlay.qml"), "utf8");
const model = readFileSync(join(import.meta.dir, "InfoModel.qml"), "utf8");
const service = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");

describe("interactive information modules", () => {
  test("reordering skips hidden cards instead of producing a visual no-op", () => {
    const source = settings.match(/function adjacentEnabledIndex\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const adjacentEnabledIndex = Function(`return (${source})`)();
    expect(adjacentEnabledIndex(["usage", "localAi", "machine"], 0, 1, { localAi: false })).toBe(2);
    expect(adjacentEnabledIndex(["changes", "needs", "projects"], 2, -1, { needs: false })).toBe(0);
    expect(adjacentEnabledIndex(["usage", "localAi", "machine"], 0, -1, {})).toBe(0);
    expect(adjacentEnabledIndex(["usage", "localAi", "machine", "media", "containers"], 2, 1, {})).toBe(3);
    expect(settings).toContain("adjacentEnabledIndex(next, from, direction, sections)");
  });

  test("persists seen change fingerprints and exposes the optional change module", () => {
    expect(settings).toContain('{ id: "changes", label: "CHANGES" }');
    expect(settings).toContain("property var seenChanges");
    expect(settings).toContain("function markChangeSeen");
    expect(view).toContain('title: "WHAT CHANGED"');
    expect(view).toContain("view.settings.markChangeSeen");
    expect(view).toContain("changeRow.change.files");
  });

  test("renders specific next-action reasons and contextual controls", () => {
    expect(settings).toContain('{ id: "needs", label: "NEXT ACTIONS" }');
    expect(view).toContain('title: "NEXT ACTIONS"');
    expect(view).toContain("attentionReason");
    expect(view).toContain("attentionPrimaryLabel");
    expect(view).toContain('text: "COPY DETAIL"');
    expect(view).toContain("activateAttention");
  });

  test("renders removable, reorderable project health with dashboard filtering", () => {
    expect(settings).toContain('{ id: "projects", label: "PROJECTS" }');
    expect(settings).toContain('property var opsOrder: ["changes", "needs", "projects"]');
    expect(settings).toContain("function enabledOpsCount");
    expect(settings).toContain("function opsVisibleIndex");
    expect(settings).toContain("function moveOps");
    expect(view).toContain('title: "PROJECT HEALTH"');
    expect(view).toContain('moveGroup: "ops"');
    expect(view).toContain('dragAxis: "horizontal"');
    expect(view).toContain("property string projectFilter");
    expect(view).toContain("function projectMatches");
    expect(view).toContain("readonly property var visibleCollisions");
    expect(view).toContain("view.projectFilter === projectRow.key");
    expect(view).toContain('text: "1–9, 0 MODULES');
    expect(view).toContain('"SUPER+I HIDE DESK · SUPER+D SHOW OVER WINDOWS"');
    expect(view).toContain('"SUPER+I HIDE DESK · SUPER+D / ESC CLOSE"');
    expect(overlay).toContain("event.key <= Qt.Key_9");
  });

  test("shows multiplexer hosting context on live cards and the inspector", () => {
    expect(view).toContain("function sessionHostLabel");
    expect(view).toContain("function sessionHostDetail");
    expect(view).toContain('text: "hosted in " + view.sessionHostLabel');
    expect(view).toContain("view.sessionHostDetail(sessionInspector.session)");
  });

  test("offers safe selectable Ollama load and unload controls", () => {
    expect(settings).toContain("property string selectedOllamaModel");
    expect(settings).toContain("function setSelectedOllamaModel");
    expect(settings).toContain("property string ollamaHost: \"\"");
    expect(settings).toContain("function setOllamaHost");
    expect(settings).toContain("function normalizeOllamaHost");
    expect(model).toContain('ollamaControlPath: decodeURIComponent(Qt.resolvedUrl("ollama-control.ts")');
    expect(model).toContain("ollamaProcess.pendingFrame");
    expect(model).toContain("write(JSON.stringify(pendingFrame)");
    expect(model).toContain("environment: root.ollamaHost !== \"\" ? ({ OLLAMA_HOST: root.ollamaHost }) : ({})");
    expect(service).toContain("function setOllamaHost(v: string): void { dashboardSettings.setOllamaHost(v) }");
    expect(overlay).toContain("ollamaHost: dashboardSettings.ollamaHost");
    expect(view).toContain("function needsConfirmation");
    expect(view).toContain('view.desk.controlOllama("load"');
    expect(view).toContain('view.desk.controlOllama("unload"');
    expect(view).toContain('"CONFIRM"');
    const source = settings.match(/function normalizeOllamaHost\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const normalizeOllamaHost = Function(`return (${source})`)();
    expect(normalizeOllamaHost("http://127.0.0.1:11435")).toBe("http://127.0.0.1:11435");
    expect(normalizeOllamaHost("127.0.0.1:11435")).toBe("http://127.0.0.1:11435");
    expect(normalizeOllamaHost("http://user:secret@127.0.0.1:11435")).toBe("");
    expect(normalizeOllamaHost("")).toBe("");
  });

  test("deduplicates configurable attention and lifecycle notifications", () => {
    expect(settings).toContain("property var notificationEvents");
    expect(settings).toContain("function claimNotificationEvent");
    expect(settings).toContain("function notificationsAllowed");
    expect(settings).toContain("function toggleNotificationProvider");
    expect(view).toContain('text: "ALERTS "');
    // The chip must reflect the configured window, not a hardcoded 22–08.
    expect(view).toContain('text: "QUIET " + (view.settings.quietStartHour < 10 ? "0" : "") + view.settings.quietStartHour');
    expect(view).not.toContain('"QUIET 22–08 "');
    expect(service).toContain('"omarchy-notification-send"');
    expect(service).toContain("dashboardSettings.claimNotificationEvent");
    expect(service).toContain('"nixfred.infomarchy", "{}"');
  });
});

describe("usage trend chart", () => {
  test("renders a per-provider 7-day series with a tokens / value toggle and estimated value lines", () => {
    const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
    expect(view).toContain('property string usageMetric: "tokens"');
    expect(view).toContain("readonly property var usageSeries");
    expect(view).toContain("id: trendCanvas");
    expect(view).toContain('text: view.usageMetric === "value" ? "≈ $ VALUE" : "TOKENS"');
    expect(view).toContain("up.u.usageStatusText");
    expect(view).toContain("color: Util.alpha(up.tone, 0.07)");
    expect(view).toContain("border.color: Util.alpha(up.tone, 0.28)");
    expect(view).toContain("usageTrend.hovered");
    expect(view).toContain('"% cache reads"');
    expect(view).toContain('"unpriced"');
  });
});

describe("multiplexer-aware focus", () => {
  test("cards, attention rows and the inspector jump into the hosting multiplexer", () => {
    const model = readFileSync(join(import.meta.dir, "InfoModel.qml"), "utf8");
    const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
    expect(model).toContain("function focusHerdrPane(host)");
    expect(model).toContain('["bun", root.herdrFocusPath, sock, workspace, tab, pane]');
    expect(model).toContain('["select-window", "-t", pane]');
    expect(model).not.toContain('["pane", "focus", "--pane", pane]');
    expect(view).toContain("else if (view.desk.focusSession(sc.modelData)) view.navigated()");
    expect(model).toContain("function focusBoomuxShell(host)");
    expect(model).toContain('["boomux", "open", shell]');
    expect(view).toContain("if (view.desk.focusSession(item)) { view.navigated(); return true }");
    expect(view).toContain("view.desk.focusSession(sessionInspector.session)");
  });
});

describe("overlay shows the real desktop", () => {
  test("SUPER+D paints the wallpaper, and SUPER+I applies inside the overlay", () => {
    const overlay = readFileSync(join(import.meta.dir, "Overlay.qml"), "utf8");
    expect(overlay).toContain('source: root.videoBackground ? "" : Util.fileUrl(root.background)');
    expect(overlay).toContain("opacity: dashboardSettings.ready && dashboardSettings.dashboardVisible ? root.wallpaperOpacity : 1.0");
    expect(overlay).toContain("visible: dashboardSettings.ready && dashboardSettings.dashboardVisible\n          onNavigated: root.close()");
    expect(overlay).not.toContain("Util.alpha(infoModel.themeBackground, 0.88)");
  });

  test("SUPER+D leaves the bar visible", () => {
    expect(overlay).toContain("exclusionMode: ExclusionMode.Normal");
  });
});

describe("a video wallpaper is OWE's, and the desk steps aside for it", () => {
  // Omarchy 4.5 plays video in its own daemon (OWE) on its own background layer.
  // Its BackgroundMedia is stills-only, so a player of ours would be dead code
  // that logs a warning on every video. The desk goes see-through instead.
  const wallpaper = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");
  const overlay = readFileSync(join(import.meta.dir, "Overlay.qml"), "utf8");

  test("each surface is handed only its own kind of file", () => {
    expect(wallpaper).toContain("readonly property bool videoBackground: root.isVideo(root.background)");
    expect(overlay).toContain("readonly property bool videoBackground: root.isVideo(root.background)");
    expect(wallpaper).toContain('source: root.passthrough ? "" : root.imageUrl(root.background)');
    expect(wallpaper).toContain('playing: !root.passthrough && !panel.fullscreenHere');
    expect(overlay).toContain('source: root.videoBackground ? "" : Util.fileUrl(root.background)');
  });

  test("Omarchy decides what a video is, and an older one still gets an answer", () => {
    // Both surfaces paint the wallpaper, so both must agree on what a video is
    // — and agree with the Omarchy they are running on.
    for (const [name, source] of [["Infomarchy.qml", wallpaper], ["Overlay.qml", overlay]] as const) {
      const fn = source.match(/function isVideo\(path\) \{[\s\S]*?\n  \}/)?.[0];
      expect(fn, name).toBeTruthy();

      // A format added to Omarchy is understood here without a change.
      const withUtil = Function("Util", `return (${fn})`)({ isVideoPath: (p: string) => /\.(mp4|gif)$/i.test(String(p || "")) });
      expect(withUtil("/bg/matrix-vortex.mp4"), name).toBe(true);
      expect(withUtil("/bg/added-later.gif"), name).toBe(true);
      expect(withUtil("/bg/still.png"), name).toBe(false);

      // An Omarchy whose Util predates video wallpapers has no such function.
      // Calling it anyway would take the plugin down on exactly the desktops
      // the fallback exists for.
      const noUtil = Function("Util", `return (${fn})`)({});
      expect(() => noUtil("/bg/still.png"), name).not.toThrow();
      expect(noUtil("/bg/matrix-vortex.mp4"), name).toBe(true);
      expect(noUtil("/bg/clip.WEBM"), name).toBe(true);
      expect(noUtil("/bg/still.png"), name).toBe(false);
      expect(noUtil(""), name).toBe(false);
      expect(noUtil(null), name).toBe(false);
    }
  });

  test("the desk goes see-through for a video instead of painting a player", () => {
    expect(wallpaper).toContain("readonly property bool passthrough: dashboardSettings.wallpaperPassthrough || root.videoBackground");
    expect(wallpaper).toContain('color: root.passthrough ? "transparent" : infoModel.themeBackground');
    expect(wallpaper).toContain("WlrLayershell.layer: root.raised ? WlrLayer.Bottom : WlrLayer.Background");
    expect(wallpaper).toContain("visible: !root.passthrough");
  });

  test("no file carries a video player of its own, and the background IPC keeps the stock contract", () => {
    for (const name of readdirSync(import.meta.dir).filter((n) => n.endsWith(".qml"))) {
      const src = readFileSync(join(import.meta.dir, name), "utf8");
      expect(src, name).not.toMatch(/BackgroundMedia|BackgroundWallpaper|playbackEnabled|audioEnabled|streamUrl|videoAudio/);
    }
    expect(existsSync(join(import.meta.dir, "BackgroundWallpaper.qml"))).toBe(false);
    for (const fn of ["stream", "stopStream", "streaming", "playback", "audio"])
      expect(wallpaper).not.toContain(`function ${fn}(`);
  });
});

describe("wallpaper passthrough is opt-in (#43)", () => {
  const wallpaper = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");
  test("passthrough does not paint a wallpaper and sits above the background layer", () => {
    expect(wallpaper).toContain("color: root.passthrough ? \"transparent\" : infoModel.themeBackground");
    expect(wallpaper).toContain("WlrLayershell.layer: root.raised ? WlrLayer.Bottom : WlrLayer.Background");
    expect(wallpaper).toContain("visible: !root.passthrough");
    expect(wallpaper).toContain("visible: root.passthrough && panel.cardsShownHere");
    expect(wallpaper).toContain("opacity: Math.max(0, Math.min(1, 1 - root.wallpaperOpacity))");
  });

  test("passthrough is off by default, and off keeps the original layer, colour and wallpaper", () => {
    expect(settings).toContain("property bool wallpaperPassthrough: false");
    expect(settings).toContain("wallpaperPassthrough = !!(parsed && parsed.wallpaperPassthrough === true)");
    expect(settings).toMatch(/catch \(e\) \{[\s\S]*?wallpaperPassthrough = false/);
    // With the flag off, every branch pinned above reduces to the original value;
    // the surface only waits for settings so a saved flag picks the right layer.
    expect(wallpaper).toContain("visible: dashboardSettings.ready && !remapGuard.remapping && !(root.passthrough && !panel.cardsShownHere)");
  });
});

describe("OWE can suspend the desk instead of disabling the plugin", () => {
  // OWE calls `background setSuspended` before it draws an intro or a video.
  // When the owner of that IPC target has no such function, OWE falls back to
  // `shell setPluginEnabled omarchy.background`, and enabling a first-party
  // plugin makes the shell disable its active clone: this plugin.
  const wallpaper = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");
  test("the background IPC target answers setSuspended", () => {
    expect(wallpaper).toContain("property bool suspended: false");
    expect(wallpaper).toMatch(/target: "background"[\s\S]*?function setSuspended\(value: string\): void \{ root\.suspended = value === "true" \}/);
  });
  test("an intro keeps the cards on screen: passthrough, with the usual tint", () => {
    expect(wallpaper).toContain("readonly property bool introActive: root.suspended && !root.videoBackground");
    expect(wallpaper).toContain("readonly property bool passthrough: dashboardSettings.wallpaperPassthrough || root.videoBackground || root.suspended || root.coverUp");
    expect(wallpaper).toContain("visible: root.passthrough && panel.cardsShownHere\n");
  });
  // The shell maps its intro cover above the desk about a second before it
  // closes it again. Hyprland's layer events are the only notice a third-party
  // plugin gets, and the plugin's own maps and unmaps raise the same events.
  test("the desk goes up for the shell's intro cover and comes down when all covers close", () => {
    expect(wallpaper).toContain("property int coverCount: 0");
    expect(wallpaper).toContain("readonly property bool coverUp: coverCount > 0");
    expect(wallpaper).toContain("function handleLayerEvent(name, data)");
    expect(wallpaper).toContain("function onRawEvent(event) { root.handleLayerEvent(event.name, event.data) }");
    expect(wallpaper).toContain("onVisibleChanged: root.noteOwnMap(visible)");
    expect(wallpaper).toContain("Timer { id: coverTimeout; interval: 10000; onTriggered: root.coverCount = 0 }");
    expect(wallpaper).toContain("Timer { id: ownMapGuard; interval: 5000; running: true }");
  });
  test("what the desk paints and which layer it sits on are decided separately", () => {
    expect(wallpaper).toContain("readonly property bool raised: dashboardSettings.wallpaperPassthrough || root.videoBackground || root.coverUp || root.suspendedWithoutCover");
    expect(wallpaper).toContain("WlrLayershell.layer: root.raised ? WlrLayer.Bottom : WlrLayer.Background");
    expect(wallpaper).toContain("onSuspendedChanged: suspendedWithoutCover = suspended && !coverUp");
  });
});

describe("background sessions are reachable", () => {
  test("a card with a background host attaches a terminal on click", () => {
    const model = readFileSync(join(import.meta.dir, "InfoModel.qml"), "utf8");
    const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
    expect(model).toContain("function attachBackground(session)");
    expect(model).toContain('["bun", root.resumePath, "claude-attach", id, String(item.cwd || "")]');
    expect(view).toContain('" · click attaches a terminal"');
  });
});

describe("zombie cleanup is explicit and two-click", () => {
  test("cards flag STALE and the inspector offers STOP SESSION / END PROCESS with confirmation", () => {
    const model = readFileSync(join(import.meta.dir, "InfoModel.qml"), "utf8");
    const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
    expect(view).toContain('text: "STALE · idle "');
    expect(view).toContain('text: armed ? "CONFIRM STOP" : "STOP SESSION"');
    expect(model).toContain('["bun", root.stopPath, "claude-stop", String(item.jobId)]');
    expect(model).toContain('["bun", root.stopPath, "term", String(Number(item.pid)), String(Math.round(Number(item.startedAt)))]');
  });

  test("END PROCESS is offered for any inspected session, not only a stale one", () => {
    // If the desk is where you noticed the session, the desk is where you
    // should be able to stop it. The old gate hid this behind stale === true,
    // so a live agent could be inspected but never ended.
    const end = view.slice(view.indexOf("id: endTag"), view.indexOf("Item { Layout.fillWidth: true }", view.indexOf("id: endTag")));
    const visible = end.match(/visible: (.+)/)![1];
    expect(visible).toContain("canEndProcess");
    expect(visible).not.toContain("stale");
    // Still two clicks, and the armed state still expires on its own.
    expect(end).toContain("if (endTag.armed) { view.desk.endProcess(sessionInspector.session)");
    expect(end).toContain("else endTag.armed = true");
    expect(end).toContain("Timer { interval: 4000; running: endTag.armed; onTriggered: endTag.armed = false }");
    // A live session's confirmation names what it is about to kill.
    expect(end).toContain('"CONFIRM: END "');
    expect(end).toContain('"END PROCESS"');
  });
});

describe("module strip spacing matches the rest of the desk", () => {
  test("the gap under the chip row is view.gap, not the tighter chip-to-chip sm", () => {
    const start = view.indexOf("id: moduleStrip");
    const column = view.lastIndexOf("ColumnLayout {", start);
    const beforeFlow = view.slice(column, view.lastIndexOf("Flow {", start));
    expect(beforeFlow).toContain("spacing: view.gap");
    expect(beforeFlow).not.toContain("spacing: Style.spacing.sm");
    const flow = view.slice(view.lastIndexOf("Flow {", start), view.indexOf("Repeater {", start));
    expect(flow).toContain("spacing: Style.spacing.sm");
  });
});

describe("right column fits a 1080p desk", () => {
  test("the per-model rows name no model, so a new one needs no edit here", () => {
    const block = view.match(/Repeater \{\s*\n\s*model: \(up\.u\.models[\s\S]*?\n                \}/)?.[0];
    expect(block).toBeTruthy();
    // Driven entirely by what the provider reported.
    expect(block).toContain("label: modelData.id");
    expect(block).toContain("fraction: up.u.hasTokenData ? (modelData.share || 0) : 0");
    // No model name may be hardcoded in the CODE. Prose may name one to
    // explain where the behaviour came from; a branch on one is the bug.
    const code = view.split("\n").filter(line => !line.trim().startsWith("//")).join("\n").toLowerCase();
    for (const name of ["fable", "opus", "astra", "gpt-", "grok-4", "sonnet", "haiku"])
      expect(code, name).not.toContain(name);
  });

  test("a Herdr card jumps to its own pane, not just the Herdr window", () => {
    // Herdr draws every workspace inside ONE window, so an agent's ancestry
    // resolves that window directly and the collector's client-window lookup
    // never runs. Gating the pane focus on `attached` meant every ordinary
    // Herdr card focused Herdr and left it on whatever was already showing.
    const branch = model.match(/else if \(host\.kind === "herdr".*?\) focusHerdrPane\(host\)/)?.[0];
    expect(branch).toBeTruthy();
    expect(branch).not.toContain("attached");
    expect(branch).toBe('else if (host.kind === "herdr") focusHerdrPane(host)');

    // The card promises this in its own label whenever there is a window, so
    // the promise and the behaviour have to agree.
    expect(view).toContain('" · click jumps to the pane"');

    // focusHerdrPane is the guard now: no valid ids, no request.
    const source = model.match(/function focusHerdrPane\(host\) \{[\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    expect(source).toContain('if (!workspace && !tab && !pane) return false');
  });

  test("a busy desk shrinks its session cards instead of burying everything below them", () => {
    // 25 sessions at six columns was five rows of eight-line cards — the whole
    // screen, with no ACTIVITY, RECENT TASKS or ops cards under it.
    expect(view).toContain("readonly property bool dense: view.sortedSessions.length > 8");

    // Columns bound the number of ROWS, because rows are what push the desk off.
    const columns = view.match(/readonly property int targetColumns: dense[\s\S]*?\n              : [^\n]*/)?.[0];
    expect(columns).toBeTruthy();
    expect(columns).toContain("Math.ceil(view.sortedSessions.length / 4)");

    const density = (n: number) => Math.max(6, Math.min(8, Math.ceil(n / 4)));
    // Measured on a real desk: left column 1327, card padding 13, gap 11.
    const rows = (n: number) => {
      const cols = density(n);
      const fitted = (1301 - 11 * (cols - 1)) / cols;
      const width = Math.max(112 * 1.3333, fitted);
      return Math.ceil(n / Math.floor((1301 + 11) / (width + 11)));
    };
    for (const n of [9, 12, 20, 25, 32]) expect(rows(n), `${n} sessions`).toBeLessThanOrEqual(4);

    // The minimum is multiplied by fontScale. A dense minimum of 138 came out
    // at 184 on a 1.33 desk, wider than the fitted width, so Flow fell back to
    // six per row and the extra columns bought nothing at all.
    expect(view).toContain("dense ? 112 :");
    expect(Math.max(112 * 1.3333, (1301 - 11 * 6) / 7)).toBeCloseTo((1301 - 11 * 6) / 7, 5);

    // A dense card drops what a glance does not need; the inspector keeps it.
    expect(view).toContain("maximumLineCount: sessionFlow.dense ? 1 : 2");
    expect((view.match(/visible: !sessionFlow\.dense && \(/g) || []).length).toBe(4);
  });

  test("a provider with no token data says so instead of reporting zero", () => {
    // Grok publishes prompts and sessions but no token totals or rate-limit
    // windows. "0 tok" would read as a measurement it never made.
    expect(view).toContain("up.u.hasTokenData ?");
    expect(view).toContain('(up.u.todaySessions ? " · " + up.u.todaySessions + " sess" : "")');
    // usageStatusText reached the QML for months and was never drawn; it is
    // the only place a provider can explain why it has no limit bars.
    expect(view).toContain("visible: !!up.u.usageStatusText && !(up.u.limits || []).length");
    expect(view).toContain('text: up.u.usageStatusText || ""');
  });

  test("ABOUT carries the version, the repo and the author, and the version is read from the manifest", () => {
    // A hardcoded version string drifts from the one the plugin ships as.
    expect(model).toContain('id: manifestFile');
    expect(model).toContain('Qt.resolvedUrl("manifest.json")');
    expect(model).toContain("root.version = String(parsed && parsed.version");
    // An in-place plugin update rewrites manifest.json under a running shell.
    expect(model).toContain("watchChanges: true");
    expect(model).toContain("onFileChanged: reload()");
    expect(model).toContain('readonly property string repoUrl: "https://github.com/nixfred/infomarchy"');
    expect(model).toContain('readonly property string authorUrl: "https://nixfred.com"');

    // The version is on the desk itself, at the quiet end of the legend line.
    expect(view).toContain('text: "Infomarchy v" + view.desk.version');
    expect(view).toContain("onClicked: view.aboutOpen = true");

    // All three required entries appear in the panel.
    expect(view).toContain('AboutLink { label: "REPOSITORY"; url: view.desk.repoUrl');
    expect(view).toContain('AboutLink { label: "AUTHOR"; url: view.desk.authorUrl');
    expect(view).toContain('text: "v" + view.desk.version');

    // Esc closes the panel before it closes the whole desk.
    expect(overlay).toContain("if (infoView.aboutOpen) infoView.aboutOpen = false; else root.close()");
  });

  test("openUrl refuses any address the plugin does not itself ship", () => {
    const source = model.match(/function openUrl\(url\) \{[\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const calls: string[][] = [];
    const root = { repoUrl: "https://github.com/nixfred/infomarchy", authorUrl: "https://nixfred.com" };
    const Quickshell = { execDetached: (argv: string[]) => { calls.push(argv); } };
    const openUrl = Function("root", "Quickshell", `return (${source})`)(root, Quickshell);

    expect(openUrl(root.repoUrl)).toBe(true);
    expect(openUrl(root.authorUrl)).toBe(true);
    expect(calls).toEqual([["xdg-open", root.repoUrl], ["xdg-open", root.authorUrl]]);

    // Anything else — including a lookalike host — never reaches xdg-open.
    for (const hostile of ["https://nixfred.com.evil.test", "file:///etc/passwd", "https://github.com/attacker/x", "", null, undefined])
      expect(openUrl(hostile as any)).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test("MACHINE is a two-column grid with a one-line footer, and the SUPER legend sits under it", () => {
    const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
    expect(view).toContain("// Cockpit density: two meters per row");
    expect(view).toContain('text: "WAN " + view.wanText()');
    expect(view).toContain('"SUPER+I hide desk  ·  SUPER+D show desktop") + "  ·  SUPER+SHIFT+I privacy ×3 off  ·  right-click a card to inspect"');
    expect(view).toContain("readonly property int metaWidth");
  });
});

describe("containers card", () => {
  test("registers a reorderable lower-right module with per-row on/off toggles", () => {
    expect(settings).toContain('{ id: "containers", label: "CONTAINERS" }');
    expect(settings).toContain('property var rightOrder: ["usage", "localAi", "remoteRoster", "fleet", "hermesHosts", "machine", "media", "containers"]');
    expect(settings).toContain('var allowed = ["usage", "localAi", "remoteRoster", "fleet", "hermesHosts", "machine", "media", "containers"]');
    expect(view).toContain('title: "CONTAINERS"');
    expect(view).toContain('moveId: "containers"');
    expect(view).toContain("component PowerToggle: Item");
    expect(view).toContain('view.desk.controlContainer(item.running ? "stop" : "start", item.name)');
    expect(view).toContain("readonly property int visibleLimit: 8");
    expect(view).toContain('visible: view.sectionEnabled("usage") || view.sectionEnabled("localAi") || view.sectionEnabled("machine") || view.sectionEnabled("media") || view.sectionEnabled("containers")');
    expect(model).toContain('containerControlPath: decodeURIComponent(Qt.resolvedUrl("container-control.ts")');
    expect(model).toContain("containerProcess.pendingFrame");
    expect(model).toContain('["start", "stop"].indexOf(operation)');
    expect(view).toContain("lit: !!modelData.running");
  });
});

describe("LOCAL AI rows stay inside the card body", () => {
  const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
  test("the provider chips are a Flow, so no rigid row can raise the column minimum above the body width", () => {
    // Four rigid Tags in a RowLayout gave the column a 514 px minimum in a 512 px body: every
    // row then laid out 2 px past the clip and lost its right border. A Flow has no minimum.
    const start = view.indexOf("id: provRow");
    const opener = view.lastIndexOf("{", start);
    const type = view.slice(view.lastIndexOf("\n", opener) + 1, opener).trim();
    expect(type).toBe("Flow");
    expect(view.slice(start, view.indexOf("\n            }", start))).not.toContain("Item { Layout.fillWidth: true }");
  });
  test("the live geometry report is exposed over IPC for measuring, not guessing", () => {
    expect(view).toContain("function geometryReport(): string");
    const service = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");
    expect(service).toContain('function geometry(): string { var v = root.activeDeskView(); return v ? v.geometryReport() : "{}" }');
  });
});

describe("the desk can be pinned to one workspace", () => {
  const settings = readFileSync(join(import.meta.dir, "InfoSettings.qml"), "utf8");
  const service = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");

  test("0 means every workspace, so an install that never sets it is unchanged", () => {
    expect(settings).toContain("property int deskWorkspace: 0");
    // Both halves of applyConfig: a missing or malformed key must land on 0,
    // never on some workspace the user never asked for.
    expect(settings).toContain("deskWorkspace = parsed && Number.isInteger(parsed.deskWorkspace) ? Math.max(0, Math.min(maxWorkspace, parsed.deskWorkspace)) : 0");
    expect(settings).toContain("persist({ deskWorkspace: deskWorkspace })");
  });

  test("an out-of-range workspace is refused, not clamped", () => {
    // Clamping would pin the desk to workspace 1 for anyone who fat-fingers a
    // value, which reads as the gate being broken rather than as a bad input.
    // Hyprland's special workspaces are negative (olrec is -1337) and are not
    // places the desk belongs.
    const setter = settings.match(/function setDeskWorkspace\(workspace\) \{[\s\S]*?\n  \}/)?.[0];
    expect(setter, "InfoSettings must expose setDeskWorkspace").toBeTruthy();
    expect(setter).toContain("value < 0 || value > maxWorkspace");
    expect(setter).toContain("value !== Math.round(value)");
    expect(setter).toContain("return false");
  });

  test("the gate hides the cards, never the wallpaper", () => {
    // Hiding the PanelWindow would take the wallpaper with it and leave every
    // other workspace on the flat theme colour. The gate belongs on cardsShownHere.
    expect(service).toContain("readonly property bool cardsShownHere: dashboardSettings.ready && dashboardSettings.dashboardVisible && panel.deskWorkspaceMatches");
    expect(service).toContain("visible: panel.cardsShownHere");
    expect(service).not.toMatch(/visible: !remapGuard\.remapping && .*deskWorkspace/);
  });

  test("an unknown workspace shows the desk rather than hiding it", () => {
    // Early in startup there is no Hyprland monitor yet. An unset gate must
    // never be the reason the dashboard is missing.
    const match = service.match(/readonly property bool deskWorkspaceMatches:[\s\S]*?deskWorkspace\n/)?.[0];
    expect(match, "Infomarchy must resolve deskWorkspaceMatches").toBeTruthy();
    expect(match).toContain("dashboardSettings.deskWorkspace === 0");
    expect(match).toContain("!visibleWorkspace");
  });

  test("the workspace is reachable over IPC, both ways", () => {
    expect(service).toContain("function setDeskWorkspace(v: string): string");
    expect(service).toContain("function getDeskWorkspace(): string");
  });
});

describe("the desk keeps refreshing", () => {
  const model = readFileSync(join(import.meta.dir, "InfoModel.qml"), "utf8");

  test("a repeating timer drives refresh, at the interval the hosts set", () => {
    // This shipped broken: the poll was replaced by FileView watches and the
    // only refresh left was one shot 750 ms after start. The desk populated
    // once and froze until you toggled it, which re-armed the one-shot and
    // made it look alive. Nothing tested that the desk refreshes at all.
    const timer = model.match(/Timer \{[^}]*interval: root\.refreshMs[^}]*\}/)?.[0];
    expect(timer, "InfoModel must poll on refreshMs").toBeTruthy();
    expect(timer).toContain("repeat: true");
    expect(timer).toContain("running: root.active");
    // Covers the first tick, so no separate initial timer is needed.
    expect(timer).toContain("triggeredOnStart: true");
  });

  test("refreshMs is actually read by something", () => {
    // Both hosts set it (4s/16s on the desk, 3s in the overlay). A property
    // set by two callers and read by none is a cadence that does not exist.
    expect(model).toContain("interval: root.refreshMs");
  });

  test("no QML file hardcodes an absolute path into somebody's home", () => {
    // The watches named a contributor's own home directory, so they could
    // never fire anywhere else. Paths come from HOME or Quickshell.env.
    for (const name of ["InfoModel.qml", "InfoView.qml", "InfoSettings.qml", "Infomarchy.qml", "Overlay.qml"]) {
      const source = readFileSync(join(import.meta.dir, name), "utf8");
      const hits = source.split("\n").filter(line => /path:\s*"\/home\//.test(line) || /"\/home\/[a-z_]/.test(line));
      expect(hits, `${name} hardcodes a home path: ${hits.join(" | ")}`).toEqual([]);
    }
  });
});

describe("an idle session drops off the desk and comes back on its own", () => {
  // Reported from a live desk: 14 cards, only two agents actually in use, the
  // rest sitting idle in herdr panes for two days. The desk is for what is
  // happening now.
  test("quiet sessions are filtered out of what the desk renders", () => {
    expect(view).toContain("readonly property var visibleSessions");
    expect(view).toContain("if (!settings.hideQuietSessions) return displaySessions");
    // The render path, the keyboard walk and the density maths must all agree
    // on the same list, or Enter focuses a card nobody can see.
    // sortedSessions IS visibleSessions in recency order and a regrouping of
    // it in "terminal" order: same cards, different sequence. Everything that
    // draws, measures or navigates must use the rendered list, or the keyboard
    // index points at a different card than the one under it.
    expect(view).toContain("model: view.sortedSessions");
    expect(view).toContain("var session = sortedSessions[keyboardSessionIndex]");
    expect(view).toContain("readonly property bool dense: view.sortedSessions.length > 8");
    expect(view).not.toContain("model: view.displaySessions");
  });

  test("a provider you explicitly grouped keeps its card", () => {
    // Asking to group a fanned-out roster is asking to keep seeing it.
    expect(view).toContain("item.grouped === true || !sessionIsQuiet(item, sessionQuietMs, now)");
  });

  test("the desk says how many it dropped, in the hint and when empty", () => {
    expect(view).toContain("readonly property int hiddenQuietCount: displaySessions.length - visibleSessions.length");
    expect(view).toContain('" idle over "');
    expect(view).toContain("still running and hidden");
  });

  test("hiding is on by default, persisted, and reversible without a rebuild", () => {
    expect(settings).toContain("property bool hideQuietSessions: true");
    expect(settings).toContain("persist({ hideQuietSessions: hideQuietSessions })");
    expect(settings).toContain("function setHideQuietSessions(enabled)");
    // An older config file predates the key; absent must not read as off.
    expect(settings).toContain("hideQuietSessions = !parsed || parsed.hideQuietSessions !== false");
    const wallpaper = readFileSync(join(import.meta.dir, "Infomarchy.qml"), "utf8");
    expect(wallpaper).toContain("function toggleHideQuiet()");
    expect(wallpaper).toContain("function setQuietMinutes(v: string)");
  });
});

describe("a project filter never makes the desk misreport the machine", () => {
  // Reported from two surfaces side by side: the wallpaper desk said
  // "1 running" while the overlay said "24 running". The filter is per-view by
  // design — the overlay is the unfiltered picture — but the desk was counting
  // its own filtered subset and presenting it as the machine's state.
  test("the header reports the real total and names the filter hiding the rest", () => {
    expect(view).toContain('" of " + view.allSessions.length + " running · filtered by "');
    // The unfiltered wording must stay exactly as it was.
    expect(view).toContain('view.sessions.length + " running"');
  });

  test("an empty list caused by a filter does not tell you to go start something", () => {
    // The advice has to match the reason. "go start something" while two dozen
    // agents run is worse than no message at all.
    const emptyState = view.match(/text: view\.desk\.bunChecked[\s\S]*?"collecting…"/)?.[0] || "";
    expect(emptyState).toContain("view.projectFilter && view.allSessions.length > 0");
    expect(emptyState).toContain("running elsewhere");
    // The filter branch must be tested BEFORE the ready branch, or the old
    // message wins and the fix is dead code.
    expect(emptyState.indexOf("view.projectFilter"))
      .toBeLessThan(emptyState.indexOf("no agents running"));
  });
});

describe("session card lines never spill into the neighbouring card", () => {
  const view = readFileSync(join(import.meta.dir, "InfoView.qml"), "utf8");
  const start = view.indexOf("hosted in \" + view.sessionHostLabel(sc.modelData)");
  // Anchored on `id: sc`: the grouped-roster list nests a second
  // `delegate: Rectangle {` inside this one, and a bare search finds that.
  const card = view.slice(view.lastIndexOf("delegate: Rectangle {\n                id: sc", start), view.indexOf("\n                MouseArea {", start));
  const block = view.slice(view.lastIndexOf("ColumnLayout", start), view.indexOf("\n                }", start));
  const tag = view.slice(view.indexOf("component Tag: Rectangle"), view.indexOf("component PowerToggle"));
  const stale = card.slice(card.indexOf("sc.modelData.stale === true"), card.indexOf("Item { Layout.fillWidth: true; Layout.minimumWidth: 0 }"));
  // Anchored on the arrow rather than on the expression: the topic is read
  // through a masked binding now, so the old literal no longer appears.
  const topicMark = block.indexOf('? "↳ "');
  const topic = block.slice(block.lastIndexOf("PlainText {", topicMark), block.indexOf("maximumLineCount", topicMark));

  test("every fill-width single-line text in a session card elides", () => {
    // The merged pid/cpu line had no elide: the taller first card's line ran under its
    // neighbour's git line ("git mainc·uclean · ram 360M"). Fill-width, one line ⇒ elide.
    const lines = block.split("\n").filter(l => l.includes("PlainText {") && l.includes("Layout.fillWidth: true") && !l.includes("wrapMode"));
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines)
      expect(line).toMatch(/elide: Text\.Elide(Right|Middle|Left)/);
  });

  test("fill-width session text can shrink below the unelided string", () => {
    // elide is a no-op until the layout may assign a width smaller than implicitWidth.
    // A STALE card's topic/git/pid then painted into the next card.
    const lines = block.split("\n").filter(l => l.includes("PlainText {") && l.includes("Layout.fillWidth: true"));
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines)
      expect(line).toMatch(/Layout\.minimumWidth: 0/);
    expect(topic).toContain("Layout.minimumWidth: 0");
    expect(topic).toContain("wrapMode: Text.Wrap");
  });

  test("the STALE chip shares leftover header space and the Tag elides when squeezed", () => {
    expect(stale).toContain("Layout.fillWidth: true");
    expect(stale).toContain("Layout.minimumWidth: 0");
    expect(stale).toContain("Layout.maximumWidth: implicitWidth");
    expect(tag).toContain("clip: true");
    expect(tag).toContain("elide: Text.ElideRight");
    expect(card).toMatch(/clip: true/);
  });
});

describe("recent tasks keep quieter providers", () => {
  test("the default 80-row window still includes OpenCode and Pi when Claude dominates", () => {
    const source = view.match(/function fairRecentWindow\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const fairRecentWindow = Function(`return (${source})`)();
    const rows = [];
    for (let i = 0; i < 90; i++) rows.push({ provider: "claude", ts: 1000 - i, session: "c" + i, text: "c" + i });
    rows.push({ provider: "opencode", ts: 10, session: "o1", text: "oc" });
    rows.push({ provider: "pi", ts: 9, session: "p1", text: "pi" });
    const mixed = fairRecentWindow(rows, 80, 6);
    expect(mixed.some((row: any) => row.provider === "opencode")).toBe(true);
    expect(mixed.some((row: any) => row.provider === "pi")).toBe(true);
    expect(mixed).toHaveLength(80);
    expect(mixed.map((row: any) => row.ts)).toEqual(mixed.map((row: any) => row.ts).sort((a: number, b: number) => b - a));
  });

  test("provider reservations preserve pinned-first ordering even below the row limit", () => {
    const source = view.match(/function fairRecentWindow\([\s\S]*?\n  \}/)?.[0];
    const fairRecentWindow = Function(`return (${source})`)();
    const pinned = { provider: "pi", ts: 1, session: "pin", text: "pinned old prompt" };
    const recent = Array.from({ length: 10 }, (_, i) => ({ provider: "claude", ts: 100 - i, session: "c" + i, text: "c" + i }));
    const quiet = { provider: "opencode", ts: 2, session: "o", text: "older quiet prompt" };
    const rows = [pinned, ...recent, quiet];
    expect(fairRecentWindow(rows, 80, 6)).toEqual(rows);
    // Selection may drop rows, but must preserve the input's relative order.
    const limited = fairRecentWindow(rows, 8, 2);
    expect(limited[0]).toBe(pinned);
    expect(limited).toContain(quiet);
    expect(limited).toHaveLength(8);
    const positions = limited.map((row: any) => rows.indexOf(row));
    expect(positions).toEqual(positions.slice().sort((a: number, b: number) => a - b));
    expect(fairRecentWindow([...rows, quiet], 80, 6)).toEqual(rows);
  });
});

describe("stream privacy mode", () => {
  test("persists a toggle that masks identity and leaves OSS project names", () => {
    expect(settings).toContain("property bool privacyMode: false");
    expect(settings).toContain("function togglePrivacyMode()");
    expect(settings).toContain("privacyMode: privacyMode");
    expect(settings).toContain("readonly property int privacyUnlockNeeded: 3");
    expect(service).toContain("function togglePrivacy(): void { dashboardSettings.togglePrivacyMode() }");
    expect(overlay).toContain("if (!event.isAutoRepeat) dashboardSettings.togglePrivacyMode()");
    expect(service).toContain("function getPrivacy(): string");
    expect(view).toContain("function wanText()");
    expect(view).toContain("function wifiLabel(net)");
    expect(view).toContain("function machineHint()");
    expect(view).toContain("function displayPath(path)");
    expect(view).toContain('return privacyMode ? "—" : (view.machine.externalIp || "—")');
    expect(view).toContain('return privacyMode ? "WIFI" : ("WIFI " + (n.ssid || ""))');
    expect(view).toContain('if (privacyMode) return "privacy · " + up');
    expect(view).toContain("p.replace(/^\\/home\\/[^/]+/, \"~\")");
    expect(view).toContain("visible: !view.privacyMode && !!mc.net.addr");
    expect(view).toContain("privacyMode || !github.login");
    expect(view).toContain("privacyMode || !view.gitea.login");
    expect(view).toContain("function displayTitle(title)");
    expect(view).toContain("view.displayTitle((sessionInspector.session.window || {}).title)");
    expect(view).toContain("view.displayTitle((sc.modelData.window || {}).title)");
    expect(view).not.toContain('text: sc.modelData.window ? (sc.modelData.window.title || "") : ""');
    expect(view).not.toContain('(sessionInspector.session.window || {}).title || "no window title"');
    expect(view).toContain("onPrivacyModeChanged: if (privacyMode && previewsEnabled) previewsEnabled = false");
    expect(view).toContain("view.previewsEnabled && !view.privacyMode");
    expect(view).toContain('text: !view.privacyMode ? "PRIVACY" : (view.settings.privacyUnlockCount > 0 ? "PRIVACY ON · " + view.settings.privacyUnlockCount + "/" + view.settings.privacyUnlockNeeded : "PRIVACY ON")');
    expect(view).not.toContain('text: "WAN " + (view.machine.externalIp || "—")');
    expect(view).not.toContain("WIFI \" + (mc.net.ssid");
  });

  test("one press enables privacy, three presses disable it", () => {
    const source = settings.match(/function privacyUnlockStep\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const privacyUnlockStep = Function(`return (${source})`)();
    expect(privacyUnlockStep(false, 0, 3)).toEqual({ on: true, count: 0 });
    expect(privacyUnlockStep(true, 0, 3)).toEqual({ on: true, count: 1 });
    expect(privacyUnlockStep(true, 1, 3)).toEqual({ on: true, count: 2 });
    expect(privacyUnlockStep(true, 2, 3)).toEqual({ on: false, count: 0 });
    expect(privacyUnlockStep(true, 5, 3)).toEqual({ on: false, count: 0 });
    expect(settings).toContain("privacyUnlockReset.restart()");
    expect(settings).toContain("readonly property int privacyUnlockMs: 2000");
    expect(service).toContain("function setPrivacy(v: string): void { dashboardSettings.setPrivacyMode(");
  });

  test("window titles lose account, host and home path under privacy", () => {
    const source = view.match(/function displayTitle\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const masked = Function("privacyMode", `return (${source})`)(true);
    const clear = Function("privacyMode", `return (${source})`)(false);
    expect(masked("larry@box: /home/larry/Projects/x")).toBe("user@host: ~/Projects/x");
    expect(masked("claude — /home/larry/work")).toBe("claude — ~/work");
    expect(masked("Processing… task")).toBe("Processing… task");
    expect(masked("")).toBe("");
    expect(clear("larry@box: /home/larry/Projects/x")).toBe("larry@box: /home/larry/Projects/x");
  });

  test("recent-task prompts keep the first four words and mask the rest", () => {
    const source = view.match(/function obfuscatePrompt\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const obfuscatePrompt = Function(`return (${source})`)();
    expect(obfuscatePrompt("one two three four five six seven")).toBe("one two three four ···");
    expect(obfuscatePrompt("one two three four five")).toBe("one two three four ···");
    expect(obfuscatePrompt("one two three four")).toBe("one two three four");
    expect(obfuscatePrompt("one two three")).toBe("one two three");
    expect(obfuscatePrompt("  one   two  three four   five  ")).toBe("one two three four ···");
    expect(obfuscatePrompt("")).toBe("");
    expect(obfuscatePrompt(null)).toBe("");
    expect(view).toContain("function displayPrompt(text)");
    expect(view).toContain("view.displayPrompt(ri.modelData.text)");
    expect(view).toContain("view.displayPrompt(promptDrawer.prompt.text)");
    expect(view).toContain("view.displayPrompt(modelData.text)");
    expect(view).not.toContain("text: ri.modelData.text || \"\"");
    expect(view).not.toContain("text: promptDrawer.prompt.text || \"\"");
  });
});

describe("github activity heatmap", () => {
  test("registers GITHUB as a removable module beside ACTIVITY and reaches it from the keyboard", () => {
    const ids = [...settings.matchAll(/\{ id: "([a-zA-Z]+)", label: "[^"]+" \}/g)].map(match => match[1]);
    expect(ids.indexOf("github")).toBe(ids.indexOf("activity") + 1);
    // 16 with CONTAINERS (#19), FLEET (#35) and HERMES HOSTS. Pinned on purpose: a module
    // added without a decision shows up here.
    expect(ids).toHaveLength(16);
    expect(ids[10]).toBe("media");
    expect(ids[11]).toBe("gitea");
    expect(ids[12]).toBe("apps");

    expect(overlay).toContain("event.key >= Qt.Key_0 && event.key <= Qt.Key_9");
    expect(overlay).toContain("event.key === Qt.Key_0 ? 9 : event.key - Qt.Key_1");
    // Key n toggles definitions[n-1]; 0 is the tenth. Documented as 4 = GITHUB, 0 = PROJECTS.
    expect(ids[3]).toBe("github");
    expect(ids[9]).toBe("projects");
    // Appended in landing order: APPS 12, CONTAINERS 13, FLEET 14 — all
    // beyond the keyboard's ten digit slots, so no existing shortcut moved.
    expect(ids[13]).toBe("containers");
    expect(ids[14]).toBe("fleet");
  });

  test("shares one HeatPanel across equally sized activity, GitHub and Gitea cards", () => {
    expect(view).toContain("component HeatPanel: Item");
    expect(view.match(/HeatPanel \{/g)).toHaveLength(3);
    expect(view).toContain('title: "GITEA · LAST 7 DAYS"');
    expect(view).toContain("cells: view.gitea.cells || []");
    expect(view).toContain("onCellClicked: function(index) { view.toggleGiteaCell(index) }");
    expect(view).toContain('title: "ACTIVITY · LAST 7 DAYS"');
    expect(view).toContain('title: "GITHUB · LAST 7 DAYS"');
    expect(view).toContain('visible: view.sectionEnabled("activity") || view.sectionEnabled("github") || view.sectionEnabled("gitea")');
    // Both cards ask for an equal share; neither may impose a minimum that pushes the other off screen.
    expect(view.match(/Layout\.preferredWidth: 1\n\s+Layout\.minimumWidth: 0\n\s+visible: view\.sectionEnabled\("(activity|github|gitea)"\)/g)).toHaveLength(3);
    expect(view).toContain("cells: view.github.cells || []");
    expect(view).toContain("kindFiltersCells: true");
    expect(view).toContain("showRepos: true");
    expect(view).toContain('kinds: ["claude", "kimi", "codex", "grok", "hermes", "opencode", "pi", "omp", "muse", "cursor", "gemini", "ollama"]');
  });

  test("explains every GitHub feed state and keeps the AI activity filter wiring intact", () => {
    for (const state of ["missing", "unauthenticated", "pending", "unavailable", "stale", "ok"]) expect(view).toContain(`case "${state}":`);
    expect(view).toContain("run gh auth login");
    expect(view).toContain("onCellClicked: function(index) { view.toggleActivityCell(index) }");
    expect(view).toContain("onKindClicked: function(kind) { view.toggleActivityProvider(kind) }");
    expect(view).toContain("onCellClicked: function(index) { view.toggleGithubCell(index) }");
    expect(view).toContain('githubCellFilter = -1; githubKindFilter = ""');
    // A pinned GitHub cell keeps its breakdown in the status line once the pointer leaves it.
    expect(view).toContain("pinnedBreakdown: true");
    expect(view).toContain('"pinned · " + panel.cellLabel(panel.selectedCell)');
  });
});


test("persisted Ollama origins reject credentials and request paths", () => {
  const source = settings.match(/function normalizeOllamaHost\([\s\S]*?\n  \}/)?.[0];
  const normalize = Function(`return (${source})`)();
  expect(normalize("127.0.0.1:11435")).toBe("http://127.0.0.1:11435");
  expect(normalize("https://ollama.example/")).toBe("https://ollama.example");
  expect(normalize("http://[::1]:11434")).toBe("http://[::1]:11434");
  for (const invalid of ["http://u:password@host", "http://host/api", "http://host?q=x", "http://host#x", "http://host:65536"]) expect(normalize(invalid)).toBe("");
});

describe("media controls card", () => {
  test("registers a reorderable lower-right MPRIS card with prev/play/next and a title line", () => {
    expect(settings).toContain('{ id: "media", label: "MEDIA" }');
    expect(settings).toContain('property var rightOrder: ["usage", "localAi", "remoteRoster", "fleet", "hermesHosts", "machine", "media", "containers"]');
    expect(view).toContain('title: "MEDIA CONTROLS"');
    expect(view).toContain('moveId: "media"');
    expect(view).toContain("import Quickshell.Services.Mpris");
    expect(view).toContain('text: "PREV"');
    expect(view).toContain('text: mediaCard.playing ? "PAUSE" : "PLAY"');
    expect(view).toContain('text: "NEXT"');
    expect(view).toContain('onClicked: mediaCard.run("previous")');
    expect(view).toContain('onClicked: mediaCard.run("playPause")');
    expect(view).toContain('onClicked: mediaCard.run("next")');
    expect(view).toContain("mediaCard.displayTitle");
    expect(view).toContain("readonly property string displayTitle: rawTitle || (player || demo ? \"no title\" : \"no media player\")");
    expect(view).not.toContain("trackArtUrl");
    const mediaBlock = view.slice(view.indexOf('id: mediaCard'), view.indexOf("Legend"));
    expect(mediaBlock).not.toContain("Image {");
    expect(mediaBlock).not.toContain("privacyMode");
  });
});


test("media selection prefers playback and skips playerctld when another player exists", () => {
  const proxySource = view.match(/function mediaIsProxy\([\s\S]*?\n  \}/)?.[0];
  const mediaIsProxy = Function(`return (${proxySource})`)();
  const body = view.match(/readonly property var mediaPlayer: \{([\s\S]*?)\n  \}/)?.[1];
  const choose = Function("view", body || "");
  const proxy = { dbusName: "org.mpris.MediaPlayer2.playerctld", isPlaying: true };
  const paused = { dbusName: "org.mpris.MediaPlayer2.test", isPlaying: false };
  const playing = { dbusName: "org.mpris.MediaPlayer2.music", isPlaying: true };
  expect(choose({ mprisPlayers: [proxy, paused, playing], mediaIsProxy })).toBe(playing);
  expect(choose({ mprisPlayers: [proxy, paused], mediaIsProxy })).toBe(paused);
  expect(choose({ mprisPlayers: [proxy], mediaIsProxy })).toBe(proxy);
  expect(choose({ mprisPlayers: [], mediaIsProxy })).toBeNull();
});

// Grok Bot runs one Electron process and the collector expands its roster into
// one card per bot, so a nine-bot roster is nine cards and, on its own, trips
// the dense-layout threshold and shrinks every other card on the desk. The desk
// groups the quiet ones back into a single card, per provider and optionally.
describe("quiet sessions group into one card per provider", () => {
  const qml = (() => {
    const names = ["sessionActivityAt", "sessionIsQuiet", "sessionGroupRow", "groupQuietSessions"];
    const sources = names.map(name => {
      const source = view.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n  \\}`))?.[0];
      expect(source, `${name} is missing from InfoView.qml`).toBeTruthy();
      return source;
    });
    // Evaluated together: they call each other by bare name in QML, so they
    // have to share one scope here too.
    return Function(`${sources.join("\n")}\nreturn { sessionActivityAt, sessionIsQuiet, sessionGroupRow, groupQuietSessions }`)();
  })();

  const NOW = 1_700_000_000_000;
  const HOUR = 3_600_000;
  const GROUPED = { "grok-bot": true };
  const bot = (project: string, agoMs: number, extra: Record<string, unknown> = {}) => ({
    provider: "grok-bot", name: "Grok Bot", project, pid: 4242,
    topicAt: NOW - agoMs, resources: { cpuPct: null, rss: null }, ...extra,
  });
  const claude = (project: string, agoMs: number) => ({
    provider: "claude", name: "claude", project, pid: 900 + agoMs, topicAt: NOW - agoMs,
  });
  const group = (rows: any[]) => qml.groupQuietSessions(rows, GROUPED, HOUR, 2, NOW);

  test("groups a provider's quiet sessions into one row after that provider's cards", () => {
    const rows = [claude("api", 0), bot("news", 4 * HOUR), bot("recipes", 9 * HOUR), claude("web", 0)];
    const grouped = group(rows);
    expect(grouped.length).toBe(3);
    // A group is taller than its neighbours and a Flow row is as tall as its
    // tallest card, so every group goes at the very end: the live cards stay
    // one uniform grid and the only overhang is at the bottom edge.
    expect(grouped[0]).toBe(rows[0]);
    expect(grouped[1]).toBe(rows[3]);
    expect(grouped[2].grouped).toBe(true);
    expect(grouped[2].provider).toBe("grok-bot");
    expect(grouped[2].members.map((m: any) => m.project)).toEqual(["news", "recipes"]);
    expect(grouped[2].project).toBe("2 quiet");
  });

  test("the group lands after the provider's loud cards, never in front of them", () => {
    const rows = [
      bot("news", 9 * HOUR),
      bot("asking", 9 * HOUR, { attention: "waiting" }),
      bot("recipes", 9 * HOUR),
      bot("broken", 9 * HOUR, { attention: "blocked" }),
      claude("api", 0),
    ];
    const grouped = group(rows);
    expect(grouped.map((r: any) => r.grouped === true ? "GROUP" : r.project))
      .toEqual(["asking", "broken", "api", "GROUP"]);
  });

  test("two grouped providers keep first-appearance order at the end", () => {
    const rows = [
      claude("api", 9 * HOUR), bot("news", 9 * HOUR), claude("web", 9 * HOUR),
      bot("recipes", 9 * HOUR), bot("live", 1000),
    ];
    const grouped = qml.groupQuietSessions(rows, { "grok-bot": true, claude: true }, HOUR, 2, NOW);
    expect(grouped.map((r: any) => r.grouped === true ? `GROUP:${r.provider}` : r.project))
      .toEqual(["live", "GROUP:claude", "GROUP:grok-bot"]);
  });

  test("a request never groups, however old; a stale notification does", () => {
    // attentionSignal has three states and they are not the same kind of thing.
    // "waiting" (blocked on your answer) and "blocked" (conflict, crash,
    // failure) are requests, and a request does not expire. "done" — ready for
    // review, or a bot holding unread replies — is a notification, and one
    // nobody has looked at for a month has stopped being news.
    const rows = [
      bot("news", 9 * HOUR),
      bot("asking", 400 * HOUR, { attention: "waiting", attentionReason: "asking is waiting for your answer" }),
      bot("broken", 400 * HOUR, { attention: "blocked" }),
      bot("stale-unread", 400 * HOUR, { attention: "done" }),
      bot("fresh-unread", 60_000, { attention: "done" }),
      bot("working", 400 * HOUR, { busy: true }),
      bot("recipes", 9 * HOUR),
    ];
    const grouped = group(rows);
    expect(grouped.map((row: any) => row.grouped === true ? "GROUP" : row.project))
      .toEqual(["asking", "broken", "fresh-unread", "working", "GROUP"]);
    expect(grouped[4].members.map((m: any) => m.project)).toEqual(["news", "stale-unread", "recipes"]);
    // Grouped-but-unseen is counted so the card can say so rather than hide it.
    expect(grouped[4].review).toBe(1);
  });

  test("a recently active session keeps its own card", () => {
    const rows = [bot("news", 9 * HOUR), bot("live", 2 * 60_000), bot("recipes", 9 * HOUR)];
    const grouped = group(rows);
    expect(grouped.length).toBe(2);
    expect(grouped[0].project).toBe("live");
    expect(grouped[1].members.map((m: any) => m.project)).toEqual(["news", "recipes"]);
  });

  test("grouping one card into one card is refused", () => {
    const rows = [bot("news", 9 * HOUR), bot("live", 60_000)];
    expect(group(rows)).toEqual(rows);
    // ...and the floor cannot be argued below two.
    expect(qml.groupQuietSessions(rows, GROUPED, HOUR, 1, NOW)).toEqual(rows);
    expect(qml.groupQuietSessions(rows, GROUPED, HOUR, 0, NOW)).toEqual(rows);
  });

  test("a provider with grouping off is passed through untouched", () => {
    const rows = [bot("news", 9 * HOUR), bot("recipes", 9 * HOUR), bot("chat", 9 * HOUR)];
    expect(qml.groupQuietSessions(rows, { "grok-bot": false }, HOUR, 2, NOW)).toEqual(rows);
    expect(qml.groupQuietSessions(rows, {}, HOUR, 2, NOW)).toEqual(rows);
    // Enabling one provider never groups another.
    const mixed = [claude("api", 9 * HOUR), claude("web", 9 * HOUR), ...rows];
    const grouped = qml.groupQuietSessions(mixed, GROUPED, HOUR, 2, NOW);
    expect(grouped.slice(0, 2)).toEqual([mixed[0], mixed[1]]);
    expect(grouped[2].grouped).toBe(true);
    expect(grouped.length).toBe(3);
  });

  test("a zero window groups every idle session whatever its age", () => {
    const rows = [bot("news", 1000), bot("recipes", 2000), bot("asking", 1000, { attention: "waiting" })];
    const grouped = qml.groupQuietSessions(rows, GROUPED, 0, 2, NOW);
    expect(grouped.length).toBe(2);
    expect(grouped[0].project).toBe("asking");
    expect(grouped[1].members.map((m: any) => m.project)).toEqual(["news", "recipes"]);
  });

  test("the group reports the app's real cost once instead of once per member", () => {
    const idle = bot("news", 9 * HOUR);
    const owner = bot("recipes", 4 * HOUR, {
      resources: { cpuPct: 12.5, rss: 900, processes: 14 },
      window: { address: "0xabc", title: "Grok Bot", workspace: 3 },
      uptimeSec: 7200, session: "bot-recipes",
    });
    const row = group([idle, owner])[0];
    // attachGrokBotRoster gives the real counters to exactly one bot and nulls
    // the rest, so the group has to pick that one rather than members[0].
    expect(row.resources.cpuPct).toBe(12.5);
    expect(row.window.address).toBe("0xabc");
    expect(row.uptimeSec).toBe(7200);
    expect(row.owner).toBe(owner);
    // A group is not a repo, a git branch or something to resume.
    expect(row.cwd).toBe("");
    expect(row.git).toBeNull();
    expect(row.sessionIds).toEqual([]);
    // And it never carries an attention state of its own — those stay as cards.
    expect(row.attention).toBe("");
    // topicAt is the freshest member, so the card ages from real activity.
    expect(row.topicAt).toBe(NOW - 4 * HOUR);
    // The pid line tests every counter against null, so a member with no
    // resources at all must still produce a shaped object, not a bare one.
    const bare = qml.sessionGroupRow("grok-bot", [{ project: "a" }, { project: "b" }]);
    expect(bare.resources).toEqual({ cpuPct: null, rss: null, processes: null, gpuMemory: null });
    expect(bare.uptimeSec).toBe(0);
  });

  test("activity falls back through topicAt, idleSince then startedAt", () => {
    expect(qml.sessionActivityAt({ topicAt: 3, idleSince: 2, startedAt: 1 })).toBe(3);
    expect(qml.sessionActivityAt({ idleSince: 2, startedAt: 1 })).toBe(2);
    expect(qml.sessionActivityAt({ startedAt: 1 })).toBe(1);
    expect(qml.sessionActivityAt(null)).toBe(0);
    // No timestamp at all reads as long-idle, not brand new.
    expect(qml.sessionIsQuiet({ provider: "grok-bot" }, HOUR, NOW)).toBe(true);
  });

  test("non-array input cannot crash the session card", () => {
    expect(qml.groupQuietSessions(null, GROUPED, HOUR, 2, NOW)).toEqual([]);
    expect(qml.groupQuietSessions(undefined, GROUPED, HOUR, 2, NOW)).toEqual([]);
    expect(qml.groupQuietSessions([bot("a", HOUR), bot("b", HOUR)], null, HOUR, 2, NOW).length).toBe(2);
  });

  test("grouping is per provider and defaults on only for the roster app", () => {
    const source = settings.match(/function sessionGroupEnabled\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const enabled = (sessionGroups: Record<string, unknown>) =>
      Function("sessionGroups", "sessionGroupDefaults", `${source}\nreturn sessionGroupEnabled`)(
        sessionGroups, { "grok-bot": true });
    expect(enabled({})("grok-bot")).toBe(true);
    expect(enabled({})("claude")).toBe(false);
    expect(enabled({})("")).toBe(false);
    expect(enabled({ "grok-bot": false })("grok-bot")).toBe(false);
    expect(enabled({ claude: true })("claude")).toBe(true);
    expect(enabled({ "grok-bot": "yes" })("grok-bot")).toBe(true);
    expect(settings).toContain('readonly property var sessionGroupDefaults: ({ "grok-bot": true })');
    expect(settings).toContain("property int sessionQuietMinutes: 60");
    expect(settings).toContain('persistEntry("sessionGroups", key, !!enabled)');
    expect(settings).toContain("persist({ sessionQuietMinutes: sessionQuietMinutes })");
    expect(settings).toContain("function toggleSessionGroup(provider)");
  });

  test("a provider key is validated before it is written to dashboard.json", () => {
    const source = settings.match(/function setSessionGroup\([\s\S]*?\n  \}/)?.[0];
    expect(source).toBeTruthy();
    const state = { sessionGroups: {} as Record<string, boolean>, persists: 0 };
    const set = Function("state", "persistEntry", `
      var sessionGroups = state.sessionGroups
      ${source}
      return function(provider, enabled) {
        var result = setSessionGroup(provider, enabled)
        state.sessionGroups = sessionGroups
        return result
      }`)(state, () => { state.persists++; });
    expect(set("grok-bot", false)).toBe(true);
    expect(state.sessionGroups).toEqual({ "grok-bot": false });
    expect(state.persists).toBe(1);
    expect(set("GROK-BOT", true)).toBe(true);
    expect(state.sessionGroups).toEqual({ "grok-bot": true });
    for (const bad of ["", "has space", "x".repeat(33), "semi;colon", "../etc"]) {
      expect(set(bad, true)).toBe(false);
    }
    expect(state.persists).toBe(2);
  });

  test("the desk draws, measures and navigates the list it renders, not the raw one", () => {
    // Drawing one list while sizing from another would leave the desk dense for
    // cards it no longer draws, which is the whole problem. The rendered list
    // is sortedSessions: visibleSessions in recency order, or a regrouping of
    // it in "terminal" order. Same cards, different sequence, so every
    // consumer has to move together or the keyboard index and the measured
    // density describe a list nobody is looking at.
    expect(view).toContain("model: view.sortedSessions");
    expect(view).toContain("readonly property bool dense: view.sortedSessions.length > 8");
    expect(view).toContain("Math.ceil(view.sortedSessions.length / 4)");
    expect(view).toContain("Math.max(4, Math.min(6, view.sortedSessions.length))");
    expect(view).toContain("dense ? 112 : view.sortedSessions.length > 4 ? 150 : 210");
    // The delegate rings the card whose index matches, so J/K has to walk the
    // same list the Repeater does or the ring lands on the wrong card.
    expect(view).toContain("keyboardSessionIndex = (keyboardSessionIndex + Number(delta) + sortedSessions.length) % sortedSessions.length");
    expect(view).toContain("var session = sortedSessions[keyboardSessionIndex]");
    expect(view).not.toContain("model: view.sessions\n");
  });

  test("the group is announced, reversible and never silently under-reports", () => {
    // SESSIONS still counts every running agent; the group is stated separately.
    expect(view).toContain('view.sessions.length + " running"');
    expect(view).toContain('view.groupedSessionCount ? " · " + view.groupedSessionCount + " quiet grouped"');
    // The toggle lives on the card, not in the module strip. That strip lists
    // the panes below it, so a per-provider display rule does not belong there
    // — and it must stay untouched, SectionChip included.
    const strip = view.slice(view.indexOf("id: moduleStrip"), view.indexOf("RowLayout {", view.indexOf("id: moduleStrip")));
    expect(strip).not.toContain("SessionGroup");
    expect(strip).not.toContain("toggleSessionGroup");
    expect(strip).not.toContain("groupableProviders");
    const chipStart = view.indexOf("component SectionChip");
    const chip = view.slice(chipStart, view.indexOf("\n  component ", chipStart + 1));
    expect(chip).toContain("required property var section");
    expect(chip).toContain('text: (parent.selected ? "● " : "○ ") + parent.section.label');
    expect(chip).toContain("onClicked: view.settings.toggleSection(parent.section.id)");
    expect(chip).not.toContain("signal toggled()");

    // Grouping is a property of a provider, and the provider is named on every
    // one of its cards — including the group itself, so there is a way back.
    expect(view).toContain("function sessionGroupToggleable(provider)");
    expect(view).toContain("readonly property bool toggles: view.sessionGroupToggleable(sc.modelData.provider)");
    expect(view).toContain("view.settings.toggleSessionGroup(sc.modelData.provider)");
    expect(view).toContain("font.underline: providerToggle.toggles && groupToggle.containsMouse");
    expect(view).toContain('" · ▴▾ next to an agent name groups it"');
    // The caret is WHAT CHANGED's own disclosure glyph, not a new icon
    // language, and it means the same thing in both places: ▴ while the rows
    // are spread out, ▾ once they are collapsed.
    expect(view).toContain('text: changeRow.expanded ? "▴" : "▾"');
    expect(view).toContain('text: providerToggle.grouped ? "▾" : "▴"');
    const caret = view.slice(view.indexOf("id: providerToggle"), view.indexOf("id: groupToggle"));
    expect(caret).toContain("visible: providerToggle.toggles");
    expect(caret).toContain("color: groupToggle.containsMouse ? sc.tone : view.textFaint");
    expect(caret).toContain("font.pixelSize: view.deskFont.caption");
    // The card's own MouseArea is declared after this column, so without the
    // lift it sits on top and swallows every click inside the card.
    const cardStart = view.lastIndexOf("delegate: Rectangle {\n                id: sc");
    const column = view.slice(view.indexOf("id: scol", cardStart), view.indexOf("MouseArea {\n                  id: hover", cardStart));
    expect(column).toContain("z: 1");
    expect(view.indexOf("id: scol", cardStart)).toBeLessThan(view.indexOf("id: hover", cardStart));

    // The counts stay in the SESSIONS hint, in both states.
    expect(view).toContain('view.quietSessionCount + " quiet"');
    // The grouped roster stays readable and clickable, one line per member.
    expect(view).toContain("model: sc.grouped ? sc.members.slice(0, sc.memberLimit) : []");
    expect(view).toContain("view.inspectedSession = memberRow.modelData");
    // A member row's own MouseArea only ever fires because of the z lift above.
    expect(view).toContain("id: memberHover");
    // Grouped-but-unseen is stated on the card, in the slot the group's own
    // uptime (the host app's, shared by every member) would have wasted.
    expect(view).toContain('text: review ? sc.modelData.review + " to review" : view.desk.dur(sc.modelData.uptimeSec)');
    expect(view).toContain('text: "+ " + (sc.members.length - sc.memberLimit) + " more"');
    // A cap that hides exactly one member costs the same row it saves.
    const limit = Function("dense", "members", view.match(/readonly property int memberLimit: \{([\s\S]*?)\n                \}/)?.[1]
      ?.replace(/sessionFlow\.dense/g, "dense").replace(/sc\.members/g, "members") || "");
    expect(limit(true, { length: 2 })).toBe(2);
    expect(limit(true, { length: 3 })).toBe(3);
    expect(limit(true, { length: 8 })).toBe(2);
    expect(limit(false, { length: 5 })).toBe(5);
    expect(limit(false, { length: 10 })).toBe(4);
  });

  test("a provider needs two quiet sessions before the caret appears", () => {
    // A QML property body reads the root's own properties unqualified, so the
    // free names are bound as parameters here.
    const countsBody = view.match(/readonly property var quietProviderCounts: \{([\s\S]*?)\n  \}/)?.[1];
    const providersBody = view.match(/readonly property var groupableProviders: \{([\s\S]*?)\n  \}/)?.[1];
    expect(countsBody).toBeTruthy();
    expect(providersBody).toBeTruthy();
    const counts = Function("sessions", "snap", "sessionQuietMs", "sessionIsQuiet", countsBody || "");
    const providers = Function("quietProviderCounts", providersBody || "");
    const rows = [bot("news", 9 * HOUR), bot("recipes", 9 * HOUR), claude("api", 9 * HOUR), bot("live", 1000)];
    const tally = counts(rows, { ts: NOW }, HOUR, qml.sessionIsQuiet);
    expect(tally).toEqual({ "grok-bot": 2, claude: 1 });
    // claude has a quiet session but only one, so it gets no caret.
    expect(providers(tally)).toEqual(["grok-bot"]);
    expect(providers({})).toEqual([]);
  });

});

describe("the session inspector follows the session you opened", () => {
  test("a roster sharing one pid resolves to the right member", () => {
    const body = view.match(/readonly property var liveInspectedSession: \{([\s\S]*?)\n  \}/)?.[1];
    expect(body).toBeTruthy();
    const resolve = Function("inspectedSession", "sessions", body || "");
    const rows = [
      { pid: 42, provider: "grok-bot", session: "a", project: "news" },
      { pid: 42, provider: "grok-bot", session: "b", project: "recipes" },
    ];
    expect(resolve({ pid: 42, provider: "grok-bot", session: "b" }, rows)).toBe(rows[1]);
    // A provider that reports no session id still resolves on pid+provider.
    expect(resolve({ pid: 42, provider: "grok-bot" }, [rows[0]])).toBe(rows[0]);
    expect(resolve({ pid: 7, provider: "claude" }, rows)).toBeNull();
    expect(resolve(null, rows)).toBeNull();
  });
});


describe("optional development apps", () => {
  test("starts disabled and follows its explicit module setting", () => {
    const source = settings.match(/function sectionEnabled\([^\n]+/)?.[0];
    const enabled = Function("sections", `return (${source})`);
    expect(enabled({})("apps")).toBe(false);
    expect(enabled({ apps: true })("apps")).toBe(true);
    expect(enabled({})("sessions")).toBe(true);
  });
});

describe("hard refresh", () => {
  test("HARD REFRESH is the first module-strip control and forces a collector pass", () => {
    const strip = view.slice(view.indexOf("id: moduleStrip"), view.indexOf("id: leftColumn"));
    expect(strip.indexOf("HARD REFRESH")).toBeGreaterThan(-1);
    expect(strip.indexOf("HARD REFRESH")).toBeLessThan(strip.indexOf("Repeater {"));
    expect(view).toContain("onClicked: view.desk.hardRefresh()");
    expect(model).toContain("function hardRefresh()");
    expect(service).toContain("function hardRefresh(): void { infoModel.hardRefresh() }");
    expect(overlay).toContain("function hardRefresh() { infoModel.hardRefresh() }");
  });

  test("a hard refresh does nothing while the model is inactive, the same as refresh", () => {
    const body = model.slice(model.indexOf("function hardRefresh()"));
    const guard = body.indexOf("if (!root.active) return");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(body.indexOf("root.forceRefreshArmed = true"));
  });
});

describe("collector command", () => {
  // The command is a declarative binding, so no start path can drop --demo.
  const body = model.match(/\n    command: \{\n([\s\S]*?)\n    \}\n/)?.[1] || "";
  const build = (props: Record<string, unknown>) =>
    Function("root", body)({ collectorPath: "/p/collector.ts", instance: "bg", demoMode: false, forceRefreshArmed: false, ...props });

  test("is a binding and is never assigned imperatively", () => {
    expect(body).toContain("root.demoMode");
    expect(model).not.toMatch(/collector\.command\s*=/);
    expect(model).not.toContain("function collectorCommand");
  });

  test("demo mode always carries --demo, even when a hard refresh is armed", () => {
    expect(build({ demoMode: true })).toEqual(["bun", "/p/collector.ts", "--id", "bg", "--demo"]);
    const armed = build({ demoMode: true, forceRefreshArmed: true });
    expect(armed).toContain("--demo");
    expect(armed).not.toContain("--force-refresh");
  });

  test("a hard refresh adds --force-refresh outside demo mode", () => {
    expect(build({})).toEqual(["bun", "/p/collector.ts", "--id", "bg", "--shared"]);
    expect(build({ forceRefreshArmed: true })).toContain("--force-refresh");
  });

  test("--usage-visible follows the USAGE card and never rides along in demo mode", () => {
    expect(model).toContain("property bool usageVisible: false");
    expect(build({ usageVisible: true })).toContain("--usage-visible");
    expect(build({ usageVisible: false })).not.toContain("--usage-visible");
    expect(build({ demoMode: true, usageVisible: true })).not.toContain("--usage-visible");
    const bound = 'dashboardSettings.ready && dashboardSettings.dashboardVisible && dashboardSettings.sectionEnabled("usage")';
    expect(service).toContain("usageVisible: " + bound);
    // A closed overlay shows no card, so it never counts as visible.
    expect(overlay).toContain("usageVisible: root.opened && " + bound);
  });
});

describe("external roster presentation", () => {
  const start = view.indexOf("id: remoteRosterCard");
  const card = view.slice(start, view.indexOf("// ---- machine corner", start));
  test("migrates persisted order next to LOCAL AI without adding an eleventh module", () => {
    const normalize = Function(`return (${settings.match(/function normalizedRightOrder\([\s\S]*?\n  \}/)![0]})`)();
    expect(normalize(["usage", "localAi", "machine"])).toEqual(["usage", "localAi", "remoteRoster", "machine", "fleet", "hermesHosts", "media", "containers"]);
    expect(normalize(null)).toEqual(["usage", "localAi", "remoteRoster", "fleet", "hermesHosts", "machine", "media", "containers"]);
    expect(normalize(["machine", "usage", "localAi"])).toEqual(["machine", "usage", "localAi", "remoteRoster", "fleet", "hermesHosts", "media", "containers"]);
    expect(normalize(["remoteRoster", "machine", "localAi", "usage", "remoteRoster"])).toEqual(["remoteRoster", "machine", "localAi", "usage", "fleet", "hermesHosts", "media", "containers"]);
    expect(settings.slice(settings.indexOf("readonly property var definitions"), settings.indexOf("property var sections"))).not.toContain("remoteRoster");
    expect(view).toContain('|| !!view.ai.remoteRoster');
    expect(card).toContain('rightIndex("remoteRoster")');
    expect(card).toContain('title: "REMOTE"');
    expect(card).not.toMatch(/moveId:|draggable:|focusSession|inspect|resume|STOP|END/);
    expect(model).toContain('case "remote": return "Remote"');
  });
  test("the card's one action is a workspace, opt-in, and inert without one", () => {
    // Exactly one MouseArea: no per-row actions, no drag target, nothing that
    // reaches an agent — a remote agent has no window on this machine.
    expect(card.match(/MouseArea/g)).toHaveLength(1);
    expect(card).toContain("enabled: view.interactive && !!remoteRosterCard.roster.workspace");
    expect(card).toContain("onClicked: { if (view.desk.focusWorkspace(remoteRosterCard.roster.workspace)) view.navigated() }");
    expect(card).toContain('(roster.workspace ? " · click to open" : "")');
    const guard = model.match(/function focusWorkspace\(workspace\)[\s\S]*?\n  \}/)![0];
    expect(guard).toContain("if (!/^[1-9][0-9]?$/.test(ws)) return");
    expect(guard).toContain("hl.dsp.focus({ workspace = ");
    expect(guard).toContain('"hyprctl", "dispatch", "workspace", ws');
    expect(guard).not.toMatch(/exec_cmd|killactive|exit|movetoworkspace/);
  });
  test("two-row overflow includes emitted rows that do not fit", () => {
    const limit = card.match(/rowLimit: (.+)/)![1];
    const remaining = card.match(/remaining: (.+)/)![1];
    const rowLimit = Function("view", "Style", `return ${limit}`)({ height: 1080 }, { fontScale: 1 });
    const roster = { needsYou: [{}, {}, {}, {}], overflow: 2 };
    expect(rowLimit).toBe(2);
    expect(Function("roster", "rows", `return ${remaining}`)(roster, roster.needsYou.slice(0, rowLimit))).toBe(4);
    expect(Function("view", "Style", `return ${limit}`)({ height: 1440 }, { fontScale: 1 })).toBe(4);
    expect(card).toContain("delegate: PlainText");
  });
  test("1080p differential: local Flow geometry and RECENT layout bindings ignore roster", () => {
    // Source/binding regression, not a rendered-height measurement. Nine local
    // sessions intentionally exercise wrapping; roster presence must not alter it.
    const left = view.slice(view.indexOf("// LEFT COLUMN:"), view.indexOf("// RIGHT COLUMN:"));
    expect(left).not.toContain("remoteRoster");
    const expr = (pattern: RegExp) => view.match(pattern)![1];
    const evaluate = (source: string, fixture: any, extra = {}) => Function("view", "Style", ...Object.keys(extra), `return ${source}`)(fixture, { fontScale: 1 }, ...Object.values(extra));
    const fixture = { width: 1920, height: 1080, gap: 12, sessions: Array.from({ length: 9 }, (_, id) => ({ id })), ai: {}, sectionEnabled: () => true };
    function layout(ai: any) {
      // The Flow sizes from the RENDERED list, which is sortedSessions.
      const v = { ...fixture, ai, visibleSessions: fixture.sessions, sortedSessions: fixture.sessions };
      const rightColumnWidth = evaluate(expr(/rightColumnWidth: (.+)/), v, { width: v.width });
      // dense and targetColumns became multi-line bindings after this PR was
      // written; read both from source so the differential still compares what
      // the desk actually computes.
      const dense = evaluate(expr(/readonly property bool dense: (.+)/), v);
      const targetColumns = evaluate(view.match(/readonly property int targetColumns: ([\s\S]*?)\n            \/\//)![1], v, { dense });
      const minimumCardWidth = evaluate(expr(/minimumCardWidth: (.+)/), v, { dense });
      const width = evaluate(expr(/Layout.maximumWidth: (rightColumn\.visible \? [^\n]+)/), { ...v, rightColumnWidth }, { rightColumn: { visible: true }, deskLayout: { width: v.width - 4 * v.gap } });
      const fittedCardWidth = evaluate(expr(/fittedCardWidth: (.+)/), v, { width, spacing: 12, targetColumns });
      const recent = left.slice(left.indexOf("// ---- recent prompts"));
      return { targetColumns, minimumCardWidth, fittedCardWidth,
        rows: Math.ceil(v.sessions.length / targetColumns),
        recentEnabled: evaluate(recent.match(/visible: (.+)/)![1], v),
        recentMinimumHeight: evaluate(recent.match(/Layout.minimumHeight: (.+)/)![1], v) };
    }
    const absent = layout({ sessions: fixture.sessions });
    const populated = layout({ sessions: fixture.sessions, remoteRoster: { counts: { busy: 100 }, needsYou: [{}, {}, {}, {}], overflow: 96 } });
    expect(populated).toEqual(absent);
    expect(absent).toMatchObject({ targetColumns: 6, rows: 2, recentEnabled: true, recentMinimumHeight: 150 });
    // RECENT's enabled/minimum-height bindings are what this helper can assert;
    // actual on-desk visibility still needs a renderer with real font metrics.
  });
});

describe("background work stays off while the desk is hidden", () => {
  const read = (n: string) => require("fs").readFileSync(require("path").join(import.meta.dir, n), "utf8");
  test("the hymission poll runs only while the dashboard is visible on this workspace", () => {
    const qml = read("Infomarchy.qml");
    expect(qml).toContain("running: panel.cardsShownHere\n        repeat: true\n        onTriggered: if (!stageStateProc.running)");
  });
  test("the closed overlay does not poll web status", () => {
    expect(read("Overlay.qml")).toContain("InfoSettings { id: dashboardSettings; pollWeb: root.opened }");
    expect(read("InfoSettings.qml")).toContain("running: root.ready && root.webEnabled && root.pollWeb");
  });
  test("overlay hotkeys ignore Ctrl/Alt chords", () => {
    expect(read("Overlay.qml")).toContain("if (event.modifiers & (Qt.ControlModifier | Qt.AltModifier)) return");
  });
});

describe("the monitor-move guard survives an Omarchy without ScreenMoveRemap", () => {
  // Omarchy dropped ScreenMoveRemap for Hyprland 0.57 (basecamp/omarchy#17229).
  // QML refuses to load a file that names an unknown type, so naming it in the
  // service or the overlay stops the whole plugin on that Omarchy ("service
  // plugin load failed ... ScreenMoveRemap is not a type", #48). Omarchy still
  // ships and uses the pulse on Hyprland 0.56, so the type is reached through a
  // Loader by URL: used where it exists, off where it does not.
  const guard = readFileSync(join(import.meta.dir, "RemapGuard.qml"), "utf8");
  const omarchyGuard = readFileSync(join(import.meta.dir, "OmarchyScreenMoveRemap.qml"), "utf8");

  test("neither the service nor the overlay names the Omarchy type or imports qs.Ui", () => {
    for (const source of [service, overlay]) {
      expect(source).not.toContain("ScreenMoveRemap");
      expect(source).not.toMatch(/^import qs\.Ui$/m);
    }
  });

  test("only the one file that is loaded by URL names it", () => {
    expect(omarchyGuard).toMatch(/^import qs\.Ui$/m);
    expect(omarchyGuard).toMatch(/^\s*ScreenMoveRemap \{/m);
    expect(guard).not.toContain("ScreenMoveRemap {");
    expect(guard).not.toMatch(/^import qs\.Ui$/m);
    expect(guard).toContain('source: "OmarchyScreenMoveRemap.qml"');
  });

  test("without the type the guard is simply off, never a stuck-hidden surface", () => {
    expect(guard).toContain("readonly property bool remapping: loader.item ? loader.item.remapping : false");
  });

  test("both surfaces still fold the pulse into their visibility", () => {
    expect(service).toMatch(/visible: dashboardSettings\.ready && !remapGuard\.remapping && /);
    expect(overlay).toContain("visible: root.opened && !remapGuard.remapping");
    for (const source of [service, overlay]) {
      expect(source).toMatch(/RemapGuard \{\s*id: remapGuard\s*window: panel\s*\}/);
    }
  });
});

describe("a hung collector cannot freeze the desk", () => {
  test("a watchdog stops a collector that runs past a minute, through the same failure path as a bad frame", () => {
    const watchdog = model.match(/Timer \{\s*id: collectorWatchdog[\s\S]*?\n  \}/)?.[0] || "";
    expect(watchdog).toContain("running: collector.running");
    expect(watchdog).toContain("repeat: false");
    expect(Number(watchdog.match(/interval: (\d+)/)?.[1])).toBeGreaterThanOrEqual(45000);
    expect(watchdog).toContain('collector.fail("collector did not finish');
    expect(watchdog).toContain("collectorKill.restart()");
  });

  test("a process that ignores SIGTERM is killed, and only when the API exists", () => {
    const kill = model.match(/Timer \{\s*id: collectorKill[\s\S]*?\n  \}/)?.[0] || "";
    expect(kill).toContain("collector.running");
    expect(kill).toContain('typeof collector.signal === "function"');
    expect(kill).toContain("collector.signal(9)");
  });

  test("a failure frees the refresh guard: fail() stops the process, and refresh only skips while one is running", () => {
    expect(model).toMatch(/function fail\(message\) \{[\s\S]*?if \(running\) running = false/);
    expect(model).toContain("if (!root.active || collector.running || bunProbe.running) return");
  });
});

describe("pulsing costs a tenth of the frames, not a frame per vsync", () => {
  const wave = (tick: number, period: number, from: number, to: number) => {
    const source = view.match(/function wave\(periodMs, from, to\) \{[\s\S]*?\n  \}/)?.[0] || "";
    expect(source).toBeTruthy();
    return Function("view", `return (${source})`)({ pulseTick: tick, pulseStepMs: 100 })(period, from, to);
  };

  test("no infinite animation is left to keep the scene graph rendering", () => {
    expect(view).not.toContain("Animation.Infinite");
    expect(view.match(/view\.wave\(/g)?.length).toBe(3);
  });

  test("one shared clock steps no faster than ten times a second and only while the desk is visible", () => {
    const clock = view.match(/Timer \{\s*interval: view\.pulseStepMs[\s\S]*?\n  \}/)?.[0] || "";
    expect(clock).toContain("running: view.visible");
    expect(clock).toContain("repeat: true");
    expect(view).toMatch(/readonly property int pulseStepMs: (\d+)/);
    expect(Number(view.match(/readonly property int pulseStepMs: (\d+)/)?.[1])).toBeGreaterThanOrEqual(80);
  });

  test("the wave starts at `from`, turns at half the period and is back at the end", () => {
    expect(wave(0, 1400, 1, 0.2)).toBeCloseTo(1, 5);
    expect(wave(7, 1400, 1, 0.2)).toBeCloseTo(0.2, 5);   // 700 ms of 1400
    expect(wave(14, 1400, 1, 0.2)).toBeCloseTo(1, 5);
    expect(wave(0, 2400, 0.12, 0.42)).toBeCloseTo(0.12, 5);
    expect(wave(12, 2400, 0.12, 0.42)).toBeCloseTo(0.42, 5);
    expect(wave(24, 2400, 0.12, 0.42)).toBeCloseTo(0.12, 5);
    expect(wave(0, 2400, 0.72, 1)).toBeCloseTo(0.72, 5);
    expect(wave(12, 2400, 0.72, 1)).toBeCloseTo(1, 5);
  });

  test("it stays inside its range, is symmetric about the turn, and repeats", () => {
    for (let tick = 0; tick < 100; tick++) {
      const v = wave(tick, 1400, 1, 0.2);
      expect(v).toBeLessThanOrEqual(1 + 1e-9);
      expect(v).toBeGreaterThanOrEqual(0.2 - 1e-9);
      expect(wave(tick + 14, 1400, 1, 0.2)).toBeCloseTo(v, 9);
    }
    expect(wave(3, 1400, 1, 0.2)).toBeCloseTo(wave(11, 1400, 1, 0.2), 9);
  });

  test("each pulse is a binding gated on the state it signals, so a quiet desk produces no frames", () => {
    expect(view).toContain("opacity: card.glow && card.visible ? view.wave(2400, 0.12, 0.42) : 0.42");
    expect(view).toContain("opacity: sectionChip.needsAttention && sectionChip.visible ? view.wave(2400, 0.72, 1) : 1");
    expect(view).toContain("opacity: sc.busy && sc.visible ? view.wave(1400, 1, 0.2) : 1");
  });
});

describe("E4-02: InfoModel.canResume matches resume-session.ts RESUME_COMMANDS", () => {
  test("supported provider list has exact parity with RESUME_COMMANDS", async () => {
    const resumeMod = await import("./resume-session");
    const resumeSource = readFileSync(join(import.meta.dir, "resume-session.ts"), "utf8");
    const resumeKeys = (resumeMod as any).RESUME_COMMANDS
      ? Object.keys((resumeMod as any).RESUME_COMMANDS)
      : [...resumeSource.match(/const RESUME_COMMANDS[\s\S]*?=\s*\{([\s\S]*?)\n\};/)![1]
          .matchAll(/^\s*(?:"([a-z0-9-]+)"|([a-z0-9-]+)):\s*id\s*=>/gm)]
          .map(m => m[1] || m[2]);
    const canResumeSrc = model.match(/function canResume\(provider, sessionId\) \{[\s\S]*?\n  \}/)![0];
    const supported = JSON.parse(canResumeSrc.match(/var supported = (\[[^\]]+\])/)![1]) as string[];
    expect([...supported].sort()).toEqual([...resumeKeys].sort());
    const canResume = Function("root", `return (${canResumeSrc})`)({ remoteSource: false });
    for (const provider of resumeKeys) {
      expect(canResume(provider, "sess_12345678"), provider).toBe(true);
      expect(resumeMod.resumeAgentCommand(provider, "sess_12345678"), provider).not.toBeNull();
    }
    expect(canResume("unknown-agent", "sess_12345678")).toBe(false);
  });
});

describe("E4-03: pinned workspace gates dimming, tint, stage poll, passthrough and cards", () => {
  test("all five panel bindings gate on panel.cardsShownHere (which includes deskWorkspaceMatches)", () => {
    expect(service).toContain("readonly property bool cardsShownHere: dashboardSettings.ready && dashboardSettings.dashboardVisible && panel.deskWorkspaceMatches");
    expect(service).toContain("visible: dashboardSettings.ready && !remapGuard.remapping && !(root.passthrough && !panel.cardsShownHere)");
    expect(service).toContain("running: panel.cardsShownHere");
    expect(service).toContain("opacity: panel.cardsShownHere ? root.wallpaperOpacity : 1.0");
    expect(service).toContain("visible: root.passthrough && panel.cardsShownHere");
    expect(service).toContain("visible: panel.cardsShownHere");
  });
});

describe("E4-04: quiet-hidden empty state renders when sortedSessions is empty", () => {
  test("empty state gates on sortedSessions.length === 0 instead of sessions.length === 0", () => {
    const emptyBlock = view.slice(view.indexOf("visible: view.sortedSessions.length === 0"), view.indexOf('"collecting…"') + 20);
    expect(emptyBlock).toContain("view.hiddenQuietCount > 0");
    expect(view).not.toContain("visible: view.sessions.length === 0");
  });
});

describe("E4-05: keyboardless wallpaper disables text inputs and shows overlay hint", () => {
  const settingsBody = readFileSync(join(import.meta.dir, "SettingsBody.qml"), "utf8");
  const apps = readFileSync(join(import.meta.dir, "Apps.qml"), "utf8");

  test("InfoView plumbs keyboardAvailable into SettingsBody and Apps", () => {
    const appsBlock = view.slice(view.indexOf("Apps {"), view.indexOf("}", view.indexOf("Apps {")));
    expect(appsBlock).toContain("keyboardAvailable: view.keyboardAvailable");
    const sbBlock = view.slice(view.indexOf("SettingsBody {"), view.indexOf("}", view.indexOf("SettingsBody {")));
    expect(sbBlock).toContain("keyboardAvailable: view.keyboardAvailable");
  });

  test("SettingsBody and Apps default keyboardAvailable true, show hint, and disable inputs when false", () => {
    for (const [name, src] of [["SettingsBody.qml", settingsBody], ["Apps.qml", apps]] as const) {
      expect(src, name).toContain("property bool keyboardAvailable: true");
      expect(src, name).toContain("Open SUPER+D overlay to type in text fields");
      expect(src, name).toContain("enabled: root.keyboardAvailable");
      expect(src, name).toContain("readOnly: !root.keyboardAvailable");
    }
  });
});

describe("E4-06: overlay focus restoration, ESC order, modal backdrops, mutual exclusion and hotkey gating", () => {
  test("Overlay restores focus on modal close, clears modals on overlay close, orders ESC, and gates hotkeys", () => {
    expect(overlay).toContain("onOverlayOpenedChanged: if (!overlayOpened) infoView.closeModals()");
    expect(overlay).toContain("onModalOpenChanged: if (!modalOpen && panel.overlayOpened) Qt.callLater(function() { keyCatcher.forceActiveFocus() })");
    const esc = overlay.match(/Keys\.onEscapePressed: \{[^\n]+\}/)![0];
    expect(esc.indexOf("infoView.selectedPrompt")).toBeLessThan(esc.indexOf("infoView.liveInspectedSession"));
    expect(esc.indexOf("infoView.liveInspectedSession")).toBeLessThan(esc.indexOf("infoView.settingsOpen"));
    expect(esc.indexOf("infoView.settingsOpen")).toBeLessThan(esc.indexOf("infoView.aboutOpen"));
    expect(esc.indexOf("infoView.aboutOpen")).toBeLessThan(esc.indexOf("root.close()"));
    expect(overlay).toContain("if (!dashboardSettings.dashboardVisible || infoView.settingsOpen || infoView.aboutOpen || infoView.liveInspectedSession || infoView.selectedPrompt) return");
  });

  test("sessionInspector and promptDrawer have click-outside backdrops, consistent z-order, and mutual exclusion", () => {
    expect(view).toContain("onAboutOpenChanged: if (aboutOpen) { settingsOpen = false; inspectedSession = null; selectedPrompt = null }");
    expect(view).toContain("onSettingsOpenChanged: if (settingsOpen) { aboutOpen = false; inspectedSession = null; selectedPrompt = null }");
    expect(view).toContain("onInspectedSessionChanged: if (inspectedSession) { settingsOpen = false; aboutOpen = false; selectedPrompt = null }");
    expect(view).toContain("onSelectedPromptChanged: if (selectedPrompt) { settingsOpen = false; aboutOpen = false; inspectedSession = null }");
    expect(view).toContain("readonly property bool modalOpen: workOpen || settingsOpen || aboutOpen || !!liveInspectedSession || !!selectedPrompt");
    expect(view).toContain("visible: sessionInspector.visible && view.interactive");
    expect(view).toContain("visible: promptDrawer.visible && view.interactive");
    expect(view).toContain("id: sessionInspector\n    z: 101");
    expect(view).toContain("id: promptDrawer\n    z: 101");
  });
});

describe("E4-08: monitor hotplug deskViews and overlay openSettings", () => {
  test("Infomarchy tracks live deskViews and prefers a visible output", () => {
    const reg = service.match(/function registerDeskView\(v\) \{[\s\S]*?\n  \}/)![0];
    const unreg = service.match(/function unregisterDeskView\(v\) \{[\s\S]*?\n  \}/)![0];
    const active = service.match(/function activeDeskView\(\) \{[\s\S]*?\n  \}/)![0];
    const tracker = Function(`
      var deskViews = []
      ${reg}
      ${unreg}
      ${active}
      return { registerDeskView, unregisterDeskView, activeDeskView, get: () => deskViews }
    `)();
    const a = { id: "a", visible: false }, b = { id: "b", visible: true };
    tracker.registerDeskView(a);
    tracker.registerDeskView(b);
    expect(tracker.activeDeskView()).toBe(b);
    tracker.unregisterDeskView(b);
    expect(tracker.activeDeskView()).toBe(a);
    tracker.unregisterDeskView(a);
    expect(tracker.activeDeskView()).toBeNull();
    expect(service).toContain("Component.onCompleted: root.registerDeskView(this)");
    expect(service).toContain("Component.onDestruction: root.unregisterDeskView(this)");
  });

  test("Overlay openSettings opens the overlay before incrementing settingsRequest", () => {
    const fn = overlay.match(/function openSettings\(\) \{[^\n]+\}/)![0];
    expect(fn.indexOf("if (!opened) open()")).toBeGreaterThan(-1);
    expect(fn.indexOf("if (!opened) open()")).toBeLessThan(fn.indexOf("settingsRequest = settingsRequest + 1"));
  });
});

describe("E4-09: privacy mode closes notification, host, path, remote-line and preview leaks", () => {
  test("notificationBody redacts topics, home paths and user@host under privacy mode", () => {
    const fnSrc = service.match(/function notificationBody\(event, privacy\) \{[\s\S]*?\n  \}/)![0];
    const infoModel = { plainText: (v: unknown) => String(v || ""), providerLabel: (p: unknown) => String(p || "") ? "Claude" : "" };
    const notificationBody = Function("infoModel", `return (${fnSrc})`)(infoModel);
    expect(notificationBody({ provider: "claude", body: "infomarchy · secret prompt topic" }, true)).toBe("infomarchy");
    expect(notificationBody({ provider: "claude", body: "/home/alice/secret · details" }, true)).toBe("~/secret");
    expect(notificationBody({ provider: "claude", body: "/home/alice · details" }, true)).toBe("Claude session");
    expect(notificationBody({ provider: "claude", body: "alice@laptop · details" }, true)).toBe("user@host");
    expect(notificationBody({ provider: "claude", body: "infomarchy · secret prompt topic" }, false)).toBe("infomarchy · secret prompt topic");
    expect(service).toContain("var body = root.notificationBody(event, dashboardSettings.privacyMode)");
  });

  test("InfoView masks ollamaHost, remote lastLine, recent project, change/project fallbacks, and in-flight previews", () => {
    expect(view).toContain('!view.privacyMode && view.settings.ollamaHost');
    expect(view).toContain("view.displayPrompt(modelData.lastLine)");
    expect(view).toContain('view.displayPath(ri.modelData.project || "").replace(/^.*\\//, "")');
    expect(view).toContain("changeRow.modelData.project || view.displayPath(changeRow.key)");
    expect(view).toContain("projectRow.modelData.project || view.displayPath(projectRow.key)");
    const acceptSrc = view.match(/function acceptPreview\(address, rawPath\) \{[\s\S]*?\n  \}/)![0];
    const removed: string[] = [];
    const run = (previewsEnabled: boolean, privacyMode: boolean) => {
      let cache: Record<string, string> = {};
      const fn = Function("previewsEnabled", "privacyMode", "previewCache", "view", `
        ${acceptSrc}
        var out = acceptPreview("0x1", "/tmp/infomarchy-preview-abc123/preview.png")
        return { out, cache: previewCache }
      `);
      return fn(previewsEnabled, privacyMode, cache, { desk: { removePreview: (s: string) => removed.push(s) } });
    };
    expect(run(true, true).out).toBe("");
    expect(run(false, false).out).toBe("");
    expect(removed).toEqual(["file:///tmp/infomarchy-preview-abc123/preview.png", "file:///tmp/infomarchy-preview-abc123/preview.png"]);
    expect(run(true, false).out).toMatch(/^file:\/\/\/tmp\/infomarchy-preview-abc123\/preview\.png\?/);
  });
});

describe("E4-10: right-column drag reordering skips unconfigured cards and hides empty column", () => {
  test("moveRight accepts a visibility map so dragging skips empty fleet/hermesHosts", () => {
    const norm = settings.match(/function normalizedRightOrder\(value\) \{[\s\S]*?\n  \}/)![0];
    const adj = settings.match(/function adjacentEnabledIndex\([\s\S]*?\n  \}/)![0];
    const move = settings.match(/function moveRight\([\s\S]*?\n  \}/)![0];
    const harness = Function(`
      var rightOrder = ["usage", "localAi", "remoteRoster", "fleet", "hermesHosts", "machine", "media", "containers"]
      var sections = {}
      function persist() {}
      ${norm}
      ${adj}
      ${move}
      return { moveRight, order: () => rightOrder }
    `)();
    const vis = { usage: true, localAi: true, fleet: false, hermesHosts: false, machine: true, media: true, containers: true };
    expect(harness.moveRight("localAi", 1, vis)).toBe(true);
    expect(harness.order().indexOf("localAi")).toBeGreaterThan(harness.order().indexOf("machine"));
  });

  test("rightColumn hides when optional cards have no hosts and leftColumn widens", () => {
    expect(view).toContain('(view.sectionEnabled("fleet") && view.fleet.length > 0) || (view.sectionEnabled("hermesHosts") && view.hermesHosts.length > 0)');
    const maxExpr = view.match(/Layout\.maximumWidth: (rightColumn\.visible \? [^\n]+)/)![1];
    const evalMax = (visible: boolean) => Function("view", "rightColumn", "deskLayout", `return ${maxExpr}`)({ width: 1920, rightColumnWidth: 500, gap: 10 }, { visible }, { width: 1920 - 40 });
    expect(evalMax(true)).toBe(1920 - 500 - 50);
    expect(evalMax(false)).toBe(1920 - 40);
  });
});

describe("E4-11: collectorKill stops when collector exits or stops running", () => {
  test("collector stops collectorKill in onExited and when !running", () => {
    const block = model.slice(model.indexOf("id: collector"), model.indexOf("function startCollector()"));
    expect(block).toContain("} else {\n        collectorKill.stop()");
    expect(block).toContain("onExited: function(exitCode) {\n      collectorKill.stop()");
  });
});

describe("E4-12: navigation, FLEET blocked state, and IPv6 fleet focus", () => {
  test("keyboardStep handles initial < 0 for both directions and activateKeyboardSession uses focusSession", () => {
    const stepSrc = view.match(/function keyboardStep\(delta\) \{[\s\S]*?\n  \}/)![0];
    const runSteps = (len: number, deltas: number[]) => {
      const fn = Function("sortedSessions", `
        var keyboardSessionIndex = -1
        ${stepSrc}
        return function(deltas) { return deltas.map(function(d) { keyboardStep(d); return keyboardSessionIndex }) }
      `)(Array.from({ length: len }));
      return fn(deltas);
    };
    expect(runSteps(3, [-1])).toEqual([2]);
    expect(runSteps(1, [-1, -1])).toEqual([0, 0]);
    expect(runSteps(3, [1, 1, 1, 1])).toEqual([0, 1, 2, 0]);
    expect(view).toContain("if (session && view.desk.focusSession(session)) view.navigated()");
  });

  test("jumpHint handles boomux, card cursor uses sessionReachable, and activateAttention calls navigated on any action", () => {
    const jumpHint = Function(`return (${view.match(/function jumpHint\(item\) \{[\s\S]*?\n  \}/)![0]})`)();
    expect(jumpHint({ hosts: [{ kind: "boomux", shellId: "sh_12345678" }] })).toBe(" · click opens its Boomux shell");
    expect(view).toContain("cursorShape: view.sessionReachable(sc.modelData) ? Qt.PointingHandCursor : Qt.ArrowCursor");
    expect(view).toContain("if (!view.sessionReachable(item) && view.desk.canResume");
    expect(view).toContain("if (view.desk.canResume(item.provider, item.session) && view.desk.resumeSession(item.provider, item.session, item.cwd)) { view.navigated(); return true }");
    expect(view).toContain("if (view.desk.canOpenProject(item.cwd) && view.desk.openProject(item.cwd)) { view.navigated(); return true }");
    expect(view).toContain("onTapped: view.openFleetSession(fleetHost.modelData.host, fleetSession.modelData.tmux)");
    expect(view).toContain("onClicked: view.openProjectAndNavigate(changeRow.modelData.cwd)");
    expect(view).toContain("onClicked: view.openProjectAndNavigate(projectRow.modelData.cwd)");
    expect(view).toContain("onClicked: if (view.openProjectAndNavigate(sessionInspector.session.cwd)) view.inspectedSession = null");
    expect(view).toContain("onClicked: if (view.openProjectAndNavigate(promptDrawer.prompt.project)) view.selectedPrompt = null");
  });

  test("FLEET gates session rows on host.ok and highlights blocked sessions in red", () => {
    const fleet = view.slice(view.indexOf('title: "FLEET"'), view.indexOf("id: hermesHostsCard"));
    expect(fleet).toContain("model: fleetHost.modelData.ok ? (fleetHost.modelData.sessions || []) : []");
    expect(fleet).toContain('readonly property bool blocked: fleetSession.modelData.attention === "blocked"');
    expect(fleet).toContain("readonly property color statusTone: blocked ? view.desk.red : view.desk.yellow");
    expect(fleet).toContain('text: fleetSession.blocked ? "BLOCKED" : "NEEDS YOU"');
  });

  test("focusFleetSession accepts IPv6 literals and passes -- before host alias", () => {
    const fnSrc = model.match(/function focusFleetSession\(host, tmux\) \{[\s\S]*?\n  \}/)![0];
    const calls: string[][] = [];
    const focusFleetSession = Function("Quickshell", `return (${fnSrc})`)({ execDetached: (argv: string[]) => calls.push(argv) });
    expect(focusFleetSession("fd7a:115c:a1e0::1", { session: "work" })).toBe(true);
    expect(focusFleetSession("box-1.local", { session: "work" })).toBe(true);
    expect(focusFleetSession("-oProxyCommand=evil", { session: "work" })).toBe(false);
    expect(focusFleetSession("bad host", { session: "work" })).toBe(false);
    expect(calls[0].slice(0, 6)).toEqual(["uwsm-app", "--", "xdg-terminal-exec", "ssh", "-t", "--"]);
    expect(calls[0][6]).toBe("fd7a:115c:a1e0::1");
  });
});

describe("E4-13: defensive numeric, roster, and app-state guards", () => {
  test("sessionResourceLine handles missing/non-finite fields without throwing", () => {
    const finiteSrc = view.match(/function finiteNum\(value\) \{[^\n]+\}/)![0];
    const resSrc = view.match(/function sessionResourceLine\(res, verbose\) \{[\s\S]*?\n  \}/)![0];
    const format = Function("view", `${finiteSrc}\n${resSrc}\nreturn sessionResourceLine`)({ desk: { bytes: (n: number) => `${n}B` } });
    expect(format({}, false)).toBe("cpu — · ram — · — proc");
    expect(format({ cpuPct: undefined, rss: NaN, processes: Infinity }, true)).toBe("CPU —   ·   RAM —   ·   — PROCESSES");
    expect(format({ cpuPct: 12.34, rss: 512, processes: 3, gpuMemory: 1024 }, false)).toBe("cpu 12.3% · ram 512B · 3 proc · gpu 1024B");
    const apps = readFileSync(join(import.meta.dir, "Apps.qml"), "utf8");
    expect(apps).toContain('String(tile.modelData.state || "").toUpperCase()');
    const rosterBlock = view.slice(view.indexOf("id: remoteRosterCard"), view.indexOf("// ---- machine corner"));
    expect(rosterBlock).toContain("Array.isArray(roster.needsYou) ? roster.needsYou : []");
    expect(rosterBlock).toContain("(remoteRosterCard.roster.counts || {})");
  });
});

describe("E4-14: Kimi in ACTIVITY kinds and wrapping HeatPanel legend", () => {
  test("ACTIVITY includes kimi with provider color/label and HeatPanel wraps chips above heatStatus", () => {
    expect(model).toContain('case "kimi": return root.blue');
    expect(model).toContain('case "kimi": return "Kimi"');
    const legendBlock = view.slice(view.indexOf("id: legend"), view.indexOf("component Meter: Item"));
    expect(legendBlock).toContain("Flow {");
    expect(legendBlock).toContain("id: legendChips");
    expect(legendBlock).toContain("id: heatStatus");
  });
});

describe("E4-15: localAiCard.ensureSelection does not overwrite settings before ready or in demoMode", () => {
  test("ensureSelection guards on settings.ready and desk.demoMode", () => {
    const fn = view.match(/function ensureSelection\(\) \{[\s\S]*?\n          \}/)![0];
    expect(fn).toContain("if (!view.settings.ready || view.desk.demoMode) return");
  });
});

describe("E4-16: InfoModel keeps reactive theme color bindings and resets on missing colors.toml", () => {
  test("parseColors updates parsedColors and colorsFile resets onLoadFailed", () => {
    expect(model).toContain("property var parsedColors: ({})");
    expect(model).toContain("property color green: root.parsedColors.green || root.parsedColors.color2 || Commons.Color.accent");
    expect(model).toContain("property color themeBackground: root.parsedColors.background || Commons.Color.background");
    expect(model).toContain("root.parsedColors = map");
    expect(model).toContain('onLoadFailed: root.parseColors("")');
  });
});

describe("E4-17: all QML file-URL script paths decode percent-encoding", () => {
  test("every Qt.resolvedUrl file:// strip across all QML files calls decodeURIComponent", () => {
    for (const name of readdirSync(import.meta.dir).filter(n => n.endsWith(".qml"))) {
      const lines = readFileSync(join(import.meta.dir, name), "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes("Qt.resolvedUrl(") && lines[i].includes('replace(/^file:\\/\\//, "")')) {
          expect(lines[i], `${name}:${i + 1}`).toContain("decodeURIComponent(");
        }
      }
    }
  });
});

describe("E4-19/E4-20: refcounted coverCount, own-unmap isolation, dead code and UID env removal", () => {
  test("handleLayerEvent refcounts multi-monitor covers and ignores only own unmaps", () => {
    const fnSrc = service.match(/function handleLayerEvent\(name, data\) \{[\s\S]*?\n  \}/)![0];
    const noteSrc = service.match(/function noteOwnMap\(mapped\) \{[\s\S]*?\n  \}/)![0];
    const sim = Function(`
      var coverCount = 0, ownClosePending = 0
      var ownMapGuard = { running: false, interval: 5000, restart() { this.running = true } }
      var coverTimeout = { running: false, restart() { this.running = true }, stop() { this.running = false } }
      var ownCloseGuard = { running: false, restart() { this.running = true }, stop() { this.running = false } }
      ${noteSrc}
      ${fnSrc}
      return {
        open: () => handleLayerEvent("openlayer", "omarchy-background"),
        close: () => handleLayerEvent("closelayer", "omarchy-background"),
        noteOwnMap,
        clearMapGuard: () => { ownMapGuard.running = false },
        state: () => ({ coverCount, ownClosePending, timeout: coverTimeout.running, mapGuard: ownMapGuard.running }),
      }
    `)();
    // Two monitors open two covers; one close keeps coverUp active until second closes.
    sim.open();
    sim.open();
    expect(sim.state().coverCount).toBe(2);
    sim.close();
    expect(sim.state().coverCount).toBe(1);
    expect(sim.state().timeout).toBe(true);
    sim.close();
    expect(sim.state().coverCount).toBe(0);
    expect(sim.state().timeout).toBe(false);
    // Unmapping our own panel due to coverUp must NOT drop the external closelayer.
    sim.open();
    sim.noteOwnMap(false);
    expect(sim.state().mapGuard).toBe(false);
    sim.close(); // our own unmap
    expect(sim.state().coverCount).toBe(1);
    sim.close(); // external cover closing right after
    expect(sim.state().coverCount).toBe(0);
    // Remapping our own panel guards openlayer.
    sim.noteOwnMap(true);
    sim.open();
    expect(sim.state().coverCount).toBe(0);
  });

  test("dead firstScreen and unexported UID fallback are gone", () => {
    expect(service).not.toContain("firstScreen");
    expect(service).not.toContain('Quickshell.env("UID")');
    expect(overlay).not.toContain('Quickshell.env("UID")');
    expect(service).toContain('"/tmp/infomarchy-demo"');
    expect(overlay).toContain('"/tmp/infomarchy-demo"');
  });
});

