import QtQuick
import Quickshell
import Quickshell.Hyprland
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons
import qs.Commons as Commons
import "bar-insets.js" as BarInsets

// Background-layer host. Replaces omarchy.background (manifest clonedFrom), so
// the theme's wallpaper is still shown — dimmed — behind the live dashboard,
// and `omarchy-theme-bg-set` / `omarchy-theme-set` keep working through the
// same IPC target. Omarchy's theme-set calls `background themeTransition`;
// without that function the wallpaper lags on the 5s symlink poll and the
// snapshot files theme-set deletes after 3s can win the race.
Scope {
  id: root

  // Declared so omarchy-shell injects PluginShellApi (`if ("shell" in inst)`).
  // bar.position, bar.barSize and bar.barHidden on that object are live
  // bindings; the reads below are what move the desk when the bar moves
  // after this plugin has already loaded.
  property var shell: null
  readonly property int barFallbackInset: Math.round(40 * Style.fontScale)
  readonly property var barEdgeInsets: BarInsets.insets(
    shell && shell.bar ? {
      position: shell.bar.position,
      barSize: shell.bar.barSize,
      barHidden: shell.bar.barHidden
    } : null,
    barFallbackInset)

  // Match omarchy-theme-bg-set and Commons.Color.currentThemePath: $HOME/.local/state,
  // not XDG_STATE_HOME, which can point somewhere the CLI never writes.
  readonly property string home: Quickshell.env("HOME")
  readonly property string stateHome: home + "/.local/state"
  readonly property string currentBackgroundLink: stateHome + "/omarchy/current/background"
  property string background: ""
  // How much of the wallpaper survives under the glass. 0 = solid theme bg.
  property real wallpaperOpacity: 0.32
  // Transient sanitized sample data for public screenshots. Never persisted
  // across a login: the flag lives as a marker file under XDG_RUNTIME_DIR so
  // the overlay (a separate Scope with its own InfoModel) sees the same mode,
  // and the file is removed on every shell start.
  property bool demoMode: false
  // Live desk views across connected outputs, updated on monitor hotplug.
  property var deskViews: []
  function registerDeskView(v) {
    if (!v) return
    if (deskViews.indexOf(v) < 0) deskViews = deskViews.concat([v])
  }
  function unregisterDeskView(v) {
    var next = deskViews.filter(function(item) { return item && item !== v })
    if (next.length !== deskViews.length) deskViews = next
  }
  function activeDeskView() {
    var first = null
    for (var i = 0; i < deskViews.length; i++) {
      var v = deskViews[i]
      if (!v) continue
      if (!first) first = v
      if (v.visible) return v
    }
    return first
  }
  readonly property string demoMarkerPath: Quickshell.env("XDG_RUNTIME_DIR") ? Quickshell.env("XDG_RUNTIME_DIR") + "/infomarchy-demo" : "/tmp/infomarchy-demo"
  Process { id: demoMarkerWriter; property var pending: []; command: pending }
  function publishDemoMarker(on) {
    demoMarkerWriter.pending = on ? ["touch", root.demoMarkerPath] : ["rm", "-f", root.demoMarkerPath]
    demoMarkerWriter.running = true
  }
  Component.onCompleted: publishDemoMarker(false)

  // Collecting costs ~20 subprocesses a tick (/proc scan, df, ping, iw, hyprctl,
  // nvidia-smi, git per session, a full opencode.db scan). Do not pay it while
  // SUPER+I has the dashboard hidden.
  // Notifications are dispatched from THIS model's snapshots, so stopping it
  // outright while SUPER+I hides the desk would also silence every "agent
  // needs your answer" toast. Keep collecting at a quarter of the cadence
  // while hidden if alerts are on; stop entirely only when they are off too.
  InfoModel {
    id: infoModel
    refreshMs: dashboardSettings.dashboardVisible ? 4000 : 16000
    demoMode: root.demoMode
    ollamaHost: dashboardSettings.ollamaHost
    usageVisible: dashboardSettings.ready && dashboardSettings.dashboardVisible && dashboardSettings.sectionEnabled("usage")
    active: dashboardSettings.ready && (dashboardSettings.dashboardVisible || dashboardSettings.notificationsEnabled || dashboardSettings.webEnabled)
  }
  InfoSettings { id: dashboardSettings }
  readonly property string webServerPath: decodeURIComponent(Qt.resolvedUrl("web-server.ts").toString().replace(/^file:\/\//, ""))
  property bool webRetryPause: false
  function retryWebSetup() {
    if (!dashboardSettings.webEnabled || webServer.running || webRetryPause) return
    dashboardSettings.webStarting = true
    dashboardSettings.webStatusText = "Retrying setup…"
    // Pulse the existing running binding, preserving WEB off and cleanup guards.
    webRetryPause = true
    Qt.callLater(function() { root.webRetryPause = false })
  }
  Process {
    id: webServer
    command: ["bun", root.webServerPath, "serve", dashboardSettings.webAccessMode]
    running: dashboardSettings.ready && dashboardSettings.webEnabled && !dashboardSettings.webModeUnset && !webDisable.running && !root.webRetryPause
    stdout: SplitParser {
      splitMarker: "\n"
      onRead: function(line) {
        var raw = String(line || "")
        if (raw.length > 512) return
        try {
          var parsed = JSON.parse(raw)
          dashboardSettings.webReady = parsed && parsed.ready === true
          dashboardSettings.webStarting = false
          dashboardSettings.webStatusText = String(parsed.message || "").slice(0, 400)
        } catch (e) {}
      }
    }
    onRunningChanged: {
      dashboardSettings.webStarting = running
      if (!running) dashboardSettings.webReady = false
    }
    onExited: {
      dashboardSettings.webStarting = false
      dashboardSettings.webReady = false
      if (dashboardSettings.webEnabled && !dashboardSettings.webStatusText)
        dashboardSettings.webStatusText = "Web setup stopped. Choose RETRY SETUP to try again."
    }
  }
  Process {
    id: webDisable
    property var pending: ["bun", root.webServerPath, "disable"]
    command: pending
  }
  Connections {
    target: dashboardSettings
    function onWebEnabledChanged() {
      if (dashboardSettings.webEnabled) return
      webDisable.pending = ["bun", root.webServerPath, "disable"]
      webDisable.running = true
    }
  }

  function imageUrl(path) { return Util.fileUrl(path) }
  // Omarchy decides what counts as a video wallpaper; ask it when it can
  // answer, so a format added there is understood here without a change.
  // Fall back to its current list on an Omarchy whose Util predates video
  // wallpapers — calling a function that is not there would take the plugin
  // down on the very desktops the fallback exists for.
  function isVideo(path) {
    if (typeof Util.isVideoPath === "function") return Util.isVideoPath(path)
    return /\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(String(path || ""))
  }
  // A video wallpaper is OWE's. Omarchy plays video in its own daemon on its own
  // background layer, so the desk steps aside for it the way it does in
  // passthrough instead of painting a player of its own.
  readonly property bool videoBackground: root.isVideo(root.background)
  // OWE asks whichever plugin owns the `background` IPC target to stop drawing
  // while it draws the wallpaper itself: for a theme intro, and for as long as a
  // video wallpaper plays. Stock omarchy.background answers `setSuspended`.
  // Without that function OWE falls back to `shell setPluginEnabled
  // omarchy.background`, and enabling a first-party plugin makes the shell
  // disable its active clone, which is this plugin.
  property bool suspended: false
  // Suspended with a still as the wallpaper is an intro. The desk does what it
  // does for a video wallpaper: it stops painting a wallpaper and sits
  // transparent one layer above OWE, so the cards stay on screen the way the bar
  // and the dock do, with the same tint as over any other wallpaper.
  readonly property bool introActive: root.suspended && !root.videoBackground
  // Before OWE suspends this plugin, the shell maps its intro cover: a snapshot
  // of the outgoing wallpaper on the Bottom layer, which is above this surface
  // and hides the cards until it closes about a second later. Nothing on the
  // `background` IPC target announces the cover, and a third-party plugin has
  // no access to the shell's intro state, so the compositor's own events are
  // used: a layer with the wallpaper namespace that this plugin did not just
  // map or unmap itself is the cover.
  //
  // Hyprland restacks a surface last in its layer whenever its layer changes.
  // The desk therefore goes up to the Bottom layer when a cover opens, which
  // puts it above the cover, and comes back down to the Background layer when
  // the cover closes, which puts it above OWE's surface there. A second theme
  // switch during an intro maps a second cover, and the desk goes up again.
  property int coverCount: 0
  readonly property bool coverUp: coverCount > 0
  // The close event is the signal. This is only for a cover that never closes.
  Timer { id: coverTimeout; interval: 10000; onTriggered: root.coverCount = 0 }
  // This plugin's own maps raise openlayer; own unmaps raise closelayer.
  // Keep them separate so unmapping due to coverUp never drops an external
  // cover's closelayer. Shell start also maps a cover that no intro follows.
  Timer { id: ownMapGuard; interval: 5000; running: true }
  property int ownClosePending: 0
  Timer { id: ownCloseGuard; interval: 500; onTriggered: root.ownClosePending = 0 }
  function noteOwnMap(mapped) {
    if (mapped === false) {
      ownClosePending = ownClosePending + 1
      ownCloseGuard.restart()
      return
    }
    if (!ownMapGuard.running) ownMapGuard.interval = 500
    ownMapGuard.restart()
  }
  function handleLayerEvent(name, data) {
    if (data !== "omarchy-background") return
    if (name === "openlayer") {
      if (ownMapGuard.running) return
      coverCount = coverCount + 1
      coverTimeout.restart()
    } else if (name === "closelayer") {
      if (ownClosePending > 0) {
        ownClosePending = ownClosePending - 1
        if (ownClosePending === 0) ownCloseGuard.stop()
        return
      }
      if (coverCount > 0) {
        coverCount = Math.max(0, coverCount - 1)
        if (coverCount === 0) coverTimeout.stop()
      }
    }
  }
  // A suspend call with no cover seen first, as at login while the guard above
  // is running, leaves the desk wherever OWE's surface happens to stack. The
  // Bottom layer is above it for certain.
  property bool suspendedWithoutCover: false
  onSuspendedChanged: suspendedWithoutCover = suspended && !coverUp
  Connections {
    target: Hyprland
    function onRawEvent(event) { root.handleLayerEvent(event.name, event.data) }
  }
  // What the surface paints: nothing of its own while something else draws the
  // wallpaper under it.
  readonly property bool passthrough: dashboardSettings.wallpaperPassthrough || root.videoBackground || root.suspended || root.coverUp
  // Where the surface sits.
  readonly property bool raised: dashboardSettings.wallpaperPassthrough || root.videoBackground || root.coverUp || root.suspendedWithoutCover
  function refreshBackground() { if (!readlinkProc.running) readlinkProc.running = true }
  function setBackground(path) { root.trackBackground(String(path || "").trim()) }

  function trackBackground(path) {
    root.background = String(path || "").trim()
  }

  function notificationBody(event, privacy) {
    var raw = String((event || {}).body || "AI session changed")
    if (privacy) {
      raw = raw.split(" · ")[0].replace(/\/home\/[^\/\s]+/g, "~").replace(/[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/g, "user@host")
      if (!raw || raw === "~" || raw === "/") {
        var provider = infoModel.providerLabel((event || {}).provider || "")
        raw = provider ? provider + " session" : "AI session"
      }
    }
    return infoModel.plainText(raw, 240)
  }

  function dispatchNotifications() {
    if (root.demoMode || !dashboardSettings.ready || !infoModel.ready) return
    var events = (((infoModel.snap || {}).ai || {}).events || []).slice(0, 64)
    var stamp = Number((infoModel.snap || {}).ts || Date.now())
    for (var i = 0; i < events.length; i++) {
      var event = events[i] || {}, key = String(event.key || "")
      // Decide eligibility BEFORE claiming the key: a signal that arrives
      // during quiet hours or while its provider is muted used to be marked
      // delivered and never shown once alerts were allowed again.
      if (event.attentionKey && !dashboardSettings.attentionVisible(String(event.attentionKey), stamp)) continue
      if (!dashboardSettings.notificationsAllowed(String(event.provider || ""), stamp)) continue
      if (!dashboardSettings.claimNotificationEvent(key, stamp)) continue
      var title = infoModel.plainText(event.title || "Infomarchy", 100)
      var body = root.notificationBody(event, dashboardSettings.privacyMode)
      var urgency = event.urgency === "normal" ? "normal" : "low"
      Quickshell.execDetached([
        "omarchy-notification-send", "--app-name", "Infomarchy", "-u", urgency, "-t", "8000",
        title, body, "--exec", "omarchy-shell", "shell", "toggle", "nixfred.infomarchy", "{}"
      ])
    }
  }

  Connections {
    target: infoModel
    function onSnapChanged() { root.dispatchNotifications() }
    function onReadyChanged() { if (infoModel.ready) root.dispatchNotifications() }
  }
  Connections {
    target: dashboardSettings
    function onReadyChanged() { if (dashboardSettings.ready) root.dispatchNotifications() }
  }

  function applyThemePayload(colorsB64, shellB64) {
    try { Commons.Color.loadColors(Util.decodeBase64(colorsB64)) } catch (e) {}
    try { Commons.Color.loadShell(Util.decodeBase64(shellB64)) } catch (e2) {}
    Style.scheduleRefresh()
  }

  // theme-set passes a 3s snapshot as `path` and the durable symlink target as
  // `finalPath`. We skip the stock wipe animation, so we must display
  // finalPath — pointing at the snapshot would 404 after the cleanup rm.
  function themeTransition(fromPath, path, finalPath, colorsB64, shellB64) {
    root.setBackground(finalPath || path)
    root.applyThemePayload(colorsB64, shellB64)
  }

  Process {
    id: readlinkProc
    command: ["readlink", "-f", root.currentBackgroundLink]
    stdout: StdioCollector { onStreamFinished: root.trackBackground(String(text || "").trim()) }
  }
  Timer { interval: 5000; running: true; repeat: true; triggeredOnStart: true; onTriggered: root.refreshBackground() }

  Process {
    id: bgSwitchProc
    command: ["omarchy-theme-bg-switcher"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var selected = String(text || "").trim()
        if (selected.length > 0 && selected.length <= 4096 && selected.charAt(0) === "/" && !bgSetProc.running) {
          bgSetProc.command = ["omarchy-theme-bg-set", selected]
          bgSetProc.running = true
        }
      }
    }
  }

  Process {
    id: bgSetProc
    onExited: root.refreshBackground()
  }

  Process {
    id: webCidrsProc
    property var pending: []
    command: pending
  }

  // Same contract as the built-in background plugin, so the CLI keeps working.
  IpcHandler {
    target: "background"
    function refresh(): void { root.refreshBackground() }
    function set(path: string): void { root.setBackground(path) }
    function setInstant(path: string): void { root.setBackground(path) }
    function setSuspended(value: string): void { root.suspended = value === "true" }
    function transition(fromPath: string, path: string): void { root.setBackground(path) }
    function themeTransition(fromPath: string, path: string, finalPath: string, colorsB64: string, shellB64: string): void {
      root.themeTransition(fromPath, path, finalPath, colorsB64, shellB64)
    }
    function selector(): void { if (!bgSwitchProc.running) bgSwitchProc.running = true }
  }
  IpcHandler {
    target: "infomarchy"
    function refresh(): void { infoModel.refresh() }
    function hardRefresh(): void { infoModel.hardRefresh() }
    function setWallpaperOpacity(v: string): void { var n = Number(v); if (isFinite(n)) root.wallpaperOpacity = Math.max(0, Math.min(1, n)) }
    function setDashboardVisible(v: string): void { dashboardSettings.setDashboardVisible(["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function toggleDashboard(): void { dashboardSettings.toggleDashboardVisible() }
    function getDashboardVisible(): string { return dashboardSettings.dashboardVisible ? "true" : "false" }
    function setWallpaperPassthrough(v: string): void { dashboardSettings.setWallpaperPassthrough(["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function getWallpaperPassthrough(): string { return dashboardSettings.wallpaperPassthrough ? "true" : "false" }
    function setOllamaHost(v: string): void { dashboardSettings.setOllamaHost(v) }
    function getOllamaHost(): string { return String(dashboardSettings.ollamaHost || "") }
    function setPrivacy(v: string): void { dashboardSettings.setPrivacyMode(["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function togglePrivacy(): void { dashboardSettings.togglePrivacyMode() }
    function getPrivacy(): string { return dashboardSettings.privacyMode ? "true" : "false" }
    function retryWeb(): void { root.retryWebSetup() }
    function toggleWeb(): void { dashboardSettings.toggleWebChecked() }
    function copyWebUrl(): void { if (dashboardSettings.webEnabled) Quickshell.execDetached(["bun", root.webServerPath, "copy-url"]) }
    function setWebCidrs(v: string): void {
      var parts = String(v || "").split(/[\s,]+/)
      var cidrs = []
      for (var i = 0; i < parts.length && cidrs.length < 8; i++) {
        if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(parts[i])) cidrs.push(parts[i])
      }
      if (!cidrs.length) return
      var proc = webCidrsProc
      proc.pending = ["bun", root.webServerPath, "cidrs"].concat(cidrs)
      proc.running = false
      proc.running = true
    }
    function geometry(): string { var v = root.activeDeskView(); return v ? v.geometryReport() : "{}" }
    function setSection(id: string, v: string): void { dashboardSettings.setSection(id, ["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function toggleSection(id: string): void { dashboardSettings.toggleSection(id) }
    function setWebSection(id: string, v: string): void { dashboardSettings.setWebSection(id, ["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function toggleWebSection(id: string): void { dashboardSettings.toggleWebSection(id) }
    function setNotifications(v: string): void { dashboardSettings.setNotificationsEnabled(["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function toggleNotifications(): void { dashboardSettings.toggleNotificationsEnabled() }
    function setQuietHours(v: string): void { dashboardSettings.setQuietHoursEnabled(["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    // Idle sessions drop off the desk by default; this puts them back without
    // a rebuild, and setQuietMinutes moves the line they fall behind.
    function setHideQuiet(v: string): void { dashboardSettings.setHideQuietSessions(["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0) }
    function toggleHideQuiet(): void { dashboardSettings.toggleHideQuietSessions() }
    function getHideQuiet(): string { return dashboardSettings.hideQuietSessions ? "true" : "false" }
    // "recent" (newest first) or "terminal" (clickable sessions first, then
    // the supervisor-run workers nothing can jump to).
    function setSessionSort(v: string): string { return dashboardSettings.setSessionSort(String(v).toLowerCase()) ? "ok" : "usage: setSessionSort recent|terminal" }
    function getSessionSort(): string { return dashboardSettings.sessionSort }
    // always | compact | overlay | hover | never. Default always is today's strip.
    function setModuleStrip(v: string): string { return dashboardSettings.setModuleStrip(v) ? "ok" : "usage: setModuleStrip always|compact|overlay|hover|never" }
    function getModuleStrip(): string { return dashboardSettings.moduleStrip }
    // The drawer, when the strip itself is hidden. Sections still live there.
    function openSettings(): string {
      var v = root.activeDeskView()
      if (!v) return "no desk"
      v.settingsOpen = true
      return "open"
    }
    function toggleSessionSort(): void { dashboardSettings.cycleSessionSort() }
    // 0 restores the desk to every workspace.
    function setDeskWorkspace(v: string): string { return dashboardSettings.setDeskWorkspace(Number(v)) ? "ok" : "usage: setDeskWorkspace 0-" + dashboardSettings.maxWorkspace }
    function getDeskWorkspace(): string { return String(dashboardSettings.deskWorkspace) }
    function setQuietMinutes(v: string): void { dashboardSettings.setSessionQuietMinutes(Number(v)) }
    function getQuietMinutes(): string { return String(dashboardSettings.sessionQuietMinutes) }
    function toggleQuietHours(): void { dashboardSettings.toggleQuietHoursEnabled() }
    function setDemo(v: string): void {
      root.demoMode = ["1", "true", "on", "yes"].indexOf(String(v).toLowerCase()) >= 0
      root.publishDemoMarker(root.demoMode)
      infoModel.refresh()
    }
    function getDemo(): string { return root.demoMode ? "true" : "false" }
  }

  Variants {
    model: Quickshell.screens
    PanelWindow {
      id: panel
      required property var modelData
      screen: modelData
      // Hyprland leaves a mapped layer at its old global origin when a monitor
      // moves (undock). Pulse unmapped so the compositor re-places us.
      // Passthrough unmaps while the desk is hidden so this surface does not
      // eat clicks meant for the wallpaper plugin underneath. Map only after
      // settings load, so the first map already uses the saved layer.
      visible: dashboardSettings.ready && !remapGuard.remapping && !(root.passthrough && !panel.cardsShownHere)
      anchors { top: true; bottom: true; left: true; right: true }
      color: root.passthrough ? "transparent" : infoModel.themeBackground
      onVisibleChanged: root.noteOwnMap(visible)
      WlrLayershell.namespace: "omarchy-background"
      WlrLayershell.layer: root.raised ? WlrLayer.Bottom : WlrLayer.Background
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
      exclusionMode: ExclusionMode.Ignore
      // A parked background layer has been seen to drop its buffer; keep rendering.
      updatesEnabled: true

      // Each output answers for itself: a fullscreen window on one monitor
      // must not freeze the wallpaper still on show next to it.
      readonly property var hyprlandMonitor: Hyprland.monitorFor(modelData)
      readonly property var visibleWorkspace: hyprlandMonitor ? hyprlandMonitor.activeWorkspace : null
      readonly property bool fullscreenHere: visibleWorkspace ? visibleWorkspace.hasFullscreen : false
      // 0 means every workspace — the behaviour before this setting existed.
      // While the workspace is unknown (no Hyprland monitor yet, early in
      // startup) the desk stays on rather than blinking out: an unset gate
      // must never be the reason the dashboard is missing.
      readonly property bool deskWorkspaceMatches: dashboardSettings.deskWorkspace === 0
        || !visibleWorkspace || visibleWorkspace.id === dashboardSettings.deskWorkspace
      readonly property bool cardsShownHere: dashboardSettings.ready && dashboardSettings.dashboardVisible && panel.deskWorkspaceMatches

      // Re-places this surface when its monitor moves. Loaded by file, see
      // RemapGuard.qml: Omarchy dropped the type it wraps for Hyprland 0.57.
      RemapGuard {
        id: remapGuard
        window: panel
      }

      // hymission's stage sidebar reserves a left band over the background
      // layer; keep the dashboard clear of it. Polled — the reservation only
      // changes with config or monitor changes, not per frame.
      property var stageState: null
      readonly property real stageReservation: {
        var screens = stageState && stageState.screens ? stageState.screens : []
        for (var i = 0; i < screens.length; i++)
          if (screens[i].monitor === modelData.name)
            return Math.max(0, Number(screens[i].reservation) || 0)
        return 0
      }
      Process {
        id: stageStateProc
        command: ["sh", "-c", "hyprctl hymission-stage-state 2>/dev/null || true"]
        stdout: StdioCollector {
          waitForEnd: true
          onStreamFinished: {
            try { panel.stageState = JSON.parse(String(text || "").trim()) }
            catch (e) { panel.stageState = null }
          }
        }
      }
      Timer {
        interval: 1500
        triggeredOnStart: true
        // Only the visible dashboard reads the reservation (leftMargin below),
        // so a hidden desk must not fork hyprctl every 1.5 s per monitor.
        running: panel.cardsShownHere
        repeat: true
        onTriggered: if (!stageStateProc.running) stageStateProc.running = true
        onRunningChanged: if (!running) panel.stageState = null
      }

      // Dimming belongs to the dashboard. When SUPER+I hides it or a pinned
      // workspace is elsewhere, restore the wallpaper to full brightness.
      // It is carried by the wrapper so a still and a video dim alike.
      Item {
        anchors.fill: parent
        opacity: panel.cardsShownHere ? root.wallpaperOpacity : 1.0
        Behavior on opacity { NumberAnimation { duration: 300 } }

        // An Image cannot decode a video, and handing it one only logs
        // "Unsupported image format" and leaves the desk on the theme colour.
        // Each surface is given a source only for its own kind of file.
        WaveWallpaper {
          anchors.fill: parent
          visible: !root.passthrough
          source: root.passthrough ? "" : root.imageUrl(root.background)
          fillMode: Image.PreserveAspectCrop
          asynchronous: true
          cache: true
          playing: !root.passthrough && !panel.fullscreenHere
        }
      }

      // Passthrough has no image to dim. Tint what shows through: the wallpaper
      // plugin for a still, OWE's layer for a video.
      Rectangle {
        anchors.fill: parent
        visible: root.passthrough && panel.cardsShownHere
        color: infoModel.themeBackground
        opacity: Math.max(0, Math.min(1, 1 - root.wallpaperOpacity))
      }

      // Empty-desk gestures: left double-click = wallpaper switcher (stock
      // omarchy.background behavior, restored 2026-08-22), right single-click =
      // wallpaper switcher (Infomarchy addition). Stock's right-double-click
      // theme switcher is intentionally not mirrored: it would race the
      // right single-click and open two menus.
      MouseArea {
        anchors.fill: parent
        acceptedButtons: Qt.LeftButton | Qt.RightButton
        onClicked: function(mouse) {
          if (mouse.button === Qt.RightButton && !bgSwitchProc.running) bgSwitchProc.running = true
        }
        onDoubleClicked: function(mouse) {
          if (mouse.button === Qt.LeftButton && !bgSwitchProc.running) bgSwitchProc.running = true
          mouse.accepted = true
        }
      }

      InfoView {
        anchors {
          top: parent.top
          bottom: parent.bottom
          right: parent.right
          left: parent.left
          leftMargin: panel.stageReservation
        }
        desk: infoModel
        settings: dashboardSettings
        interactive: true
        keyboardAvailable: false
        topInset: root.barEdgeInsets.top
        rightInset: root.barEdgeInsets.right
        bottomInset: root.barEdgeInsets.bottom
        leftInset: root.barEdgeInsets.left
        Component.onCompleted: root.registerDeskView(this)
        Component.onDestruction: root.unregisterDeskView(this)
        // The cards, not the wallpaper: a background layer belongs to an
        // output and is drawn under every workspace on it, so pinning the desk
        // to one workspace has to be done here rather than on the surface.
        // Hiding the PanelWindow instead would take the wallpaper with it and
        // leave the other workspaces on the flat theme colour.
        visible: panel.cardsShownHere
      }
    }
  }
}
