import QtQuick
import QtQuick.Layouts
import Quickshell
import Quickshell.Io
import Quickshell.Services.Mpris
import qs.Commons
import qs.Commons as Commons

// The dashboard itself. Hosted by Infomarchy.qml (background layer) and Overlay.qml
// (summoned fullscreen). Everything is sized from Style.* and colored from the
// active theme via InfoModel, so it follows whatever Omarchy theme is set.
Item {
  id: view
  required property InfoModel desk
  required property InfoSettings settings
  property bool interactive: true
  property bool aboutOpen: false
  property bool workOpen: false
  property string previewSkin: ""
  onWorkOpenChanged: if (!workOpen) previewSkin = ""
  readonly property string skin: previewSkin || settings.skin
  readonly property color skinBackground: skin === "midnight" ? "#09162f" : skin === "graphite" ? "#23242b" : skin === "forest" ? "#082823" : desk.themeBackground
  readonly property real density: settings.density === "compact" ? 0.65 : settings.density === "expanded" ? 1.35 : 1
  readonly property var service: snap.service || ({})
  property double clockMs: Date.now()
  Timer { interval: 2000; repeat: true; running: view.visible; onTriggered: view.clockMs = Date.now() }
  readonly property int ageSeconds: Math.max(0, Math.floor((clockMs - Number(service.success || snap.ts || clockMs)) / 1000))
  readonly property bool staleReport: !!desk.error || !!service.failures || ageSeconds > 45
  readonly property string sourceLabel: privacyMode ? (service.source ? "SSH" : "LOCAL") : String(service.source || snap.host || "LOCAL").toUpperCase()
  readonly property string healthText: (!desk.ready ? "Connecting" : staleReport ? "STALE" : "Live") + "   ·   " + ageSeconds + "s ago   ·   " + Number(service.elapsed || 0) + " ms"
  readonly property string integrationSummary: {
    var providers = ai.providers || {}
    return ["claude","codex","hermes","ollama"].map(function(key) {
      var provider = providers[key] || {}
      return key.toUpperCase() + " " + (key === "ollama" ? (provider.up ? "online" : "not reachable") : provider.present ? "detected" : "no history")
    }).join("    ·    ") + "    ·    GITHUB " + ((ai.github || {}).state || "not configured")
  }
  function fleetSummary(row) {
    var stats = row.metrics || {}
    if (!row.ok) return "Unreachable"
    var agents = (row.providers || []).map(function(p) { return p.provider + " " + p.count }).join(", ")
    var summary = row.sessions ? row.sessions.length + " sessions    " + (row.needsYou || 0) + " waiting"
                               : (agents || "No agents detected") + "    ·    process counts only"
    if (stats.memory !== undefined) summary += "    RAM " + stats.memory + "%    load " + stats.load
    return summary + (stats.models && stats.models.length ? "    " + stats.models.join(", ") : "")
  }
  function diagnostics() {
    return JSON.stringify({ version: desk.version, remote: !!service.source, ageSeconds: ageSeconds,
      elapsedMs: service.elapsed, failures: service.failures, probes: ai.probes, webReady: settings.webReady, integrations: integrationSummary })
  }
  property bool settingsOpen: false
  // The background layer is created with WlrKeyboardFocus.None, so a text
  // field there can never receive keystrokes. The host sets this false and
  // the search box becomes a pointer to the overlay instead of a dead input.
  property bool keyboardAvailable: true
  // One clock for every pulse on the desk (busy dots, attention glows, the
  // NEEDS chip). Each of those used to be its own infinite animation, and an
  // animation makes the scene graph produce a frame on every vsync for as long
  // as it runs, which on a desk that always has a busy agent is always. Measured
  // with the whole desk rendered offscreen: 20% of a core while pulsing, 0%
  // with the three animations stopped, nothing else changed. A bound opacity
  // stepping ten times a second keeps the breathing and costs a tenth of the
  // frames; a tick that no binding reads dirties nothing, so it is free when
  // nothing pulses.
  readonly property int pulseStepMs: 100
  property int pulseTick: 0
  Timer {
    interval: view.pulseStepMs
    repeat: true
    running: view.visible
    onTriggered: view.pulseTick += 1
  }
  // A triangle wave eased with a cosine, starting at `from`, reaching `to` at
  // half the period and coming back: the shape of the animations it replaces.
  function wave(periodMs, from, to) {
    var phase = ((view.pulseTick * view.pulseStepMs) % periodMs) / periodMs
    var t = phase < 0.5 ? phase * 2 : (1 - phase) * 2
    return from + (to - from) * (0.5 - 0.5 * Math.cos(t * Math.PI))
  }
  // Drawn list for the module strip. compact drops disabled sections; every
  // other mode keeps the full row. Visibility is separate: overlay and never
  // take the row off the wallpaper, hover brings it back from the top edge.
  // The hover flags are written from HoverHandlers. Binding the row's visible
  // to the handler's hovered property loops, because hiding the row clears it.
  property bool stripEdgeHot: false
  property bool stripBodyHot: false
  readonly property var moduleStripSections: settings.moduleStripEntries(settings.moduleStrip, settings.definitions, settings.sections)
  readonly property bool moduleStripShown: settings.moduleStripShown(settings.moduleStrip, keyboardAvailable, stripEdgeHot || stripBodyHot)
  property int activityCellFilter: -1
  property string activityProviderFilter: ""
  // The forge heatmaps have no list to filter, so a selected cell is a pin
  // (its breakdown stays in the status line) and a selected kind recolours
  // the grid to that kind alone.
  property int giteaCellFilter: -1
  property string giteaKindFilter: ""
  property int githubCellFilter: -1
  property string githubKindFilter: ""
  property var inspectedSession: null
  property var selectedPrompt: null
  onAboutOpenChanged: if (aboutOpen) { settingsOpen = false; inspectedSession = null; selectedPrompt = null }
  onSettingsOpenChanged: if (settingsOpen) { aboutOpen = false; inspectedSession = null; selectedPrompt = null }
  onInspectedSessionChanged: if (inspectedSession) { settingsOpen = false; aboutOpen = false; selectedPrompt = null }
  onSelectedPromptChanged: if (selectedPrompt) { settingsOpen = false; aboutOpen = false; inspectedSession = null }
  readonly property bool modalOpen: workOpen || settingsOpen || aboutOpen || !!liveInspectedSession || !!selectedPrompt
  function closeModals() {
    workOpen = false
    settingsOpen = false
    aboutOpen = false
    inspectedSession = null
    selectedPrompt = null
  }
  property string usageProviderFilter: ""
  property bool usageForecastMode: false
  // Trend chart metric: tokens processed per day, or their estimated API value.
  property string usageMetric: "tokens"
  function usageMoney(value) {
    var n = Number(value || 0)
    return n >= 1000 ? "$" + (n / 1000).toFixed(1) + "k" : n >= 100 ? "$" + n.toFixed(0) : "$" + n.toFixed(2)
  }
  // Each provider's blended $/token over its lifetime, used to scale its daily
  // token series into an estimated daily value. Null when unpriced.
  function usageBlendedRate(u) {
    var v = (u || {}).value || {}, totals = v.totals || {}
    var tokens = Number(totals.inputTokens || 0) + Number(totals.outputTokens || 0) + Number(totals.cacheReadInputTokens || 0) + Number(totals.cacheCreationInputTokens || 0)
    return v.lifetime === null || v.lifetime === undefined || tokens <= 0 ? null : Number(v.lifetime) / tokens
  }
  readonly property var usageSeries: {
    var _g = view.desk.dataGeneration
    var out = []
    var keys = Object.keys(usage).filter(function(k) { return usage[k] && usage[k].ready !== false && (!usageProviderFilter || usageProviderFilter === k) })
    for (var i = 0; i < keys.length; i++) {
      var u = usage[keys[i]], daily = Array.isArray(u.dailyTokens) ? u.dailyTokens : []
      if (!daily.some(function(x) { return Number(x) > 0 })) continue
      var rate = usageBlendedRate(u)
      if (usageMetric === "value" && rate === null) continue
      out.push({ provider: keys[i], points: daily.map(function(x) { return usageMetric === "value" ? Number(x) * rate : Number(x) }) })
    }
    return out
  }
  property bool previewsEnabled: false
  // Delegates are rebuilt on every snapshot; without this, a hovered card
  // recaptured its preview every poll. Keyed by window address.
  property var previewCache: ({})
  function dropPreviews(addresses) {
    var next = {}, dropped = 0
    for (var key in previewCache) {
      if (addresses === null || addresses.indexOf(key) >= 0) { view.desk.removePreview(previewCache[key]); dropped++ }
      else next[key] = previewCache[key]
    }
    if (dropped) previewCache = next
    return dropped
  }
  // Previews are deleted when replaced (below), when the feature is turned
  // off, when their session is gone, and when this view goes away.
  onPreviewsEnabledChanged: if (!previewsEnabled) dropPreviews(null)
  onPrivacyModeChanged: if (privacyMode && previewsEnabled) previewsEnabled = false
  onAllSessionsChanged: {
    var live = {}
    for (var i = 0; i < allSessions.length; i++) if (allSessions[i].window && allSessions[i].window.address) live[String(allSessions[i].window.address)] = true
    var gone = []
    for (var key in previewCache) if (!live[key]) gone.push(key)
    if (gone.length) dropPreviews(gone)
  }
  Component.onDestruction: dropPreviews(null)
  property int keyboardSessionIndex: -1
  property string promptSearch: ""
  property string expandedChangeKey: ""
  property string projectFilter: ""
  signal navigated()

  function navigateTo(address) {
    if (!address) return
    view.desk.focusWindow(address)
    view.navigated()
  }
  function acceptPreview(address, rawPath) {
    var path = String(rawPath || "").trim()
    if (!path) return ""
    if (!previewsEnabled || privacyMode) { view.desk.removePreview("file://" + path); return "" }
    var source = "file://" + path + "?" + Date.now()
    var next = {}
    for (var key in previewCache) next[key] = previewCache[key]
    // Replacing a preview for this window: delete the old artifact first.
    if (next[address]) view.desk.removePreview(next[address])
    next[address] = source
    previewCache = next
    return source
  }
  function openProjectAndNavigate(cwd) {
    if (view.desk.openProject(cwd)) { view.navigated(); return true }
    return false
  }
  function openFleetSession(host, tmux) {
    if (view.desk.focusFleetSession(host, tmux)) { view.navigated(); return true }
    return false
  }
  function rightCardVisibility() {
    return {
      usage: sectionEnabled("usage"),
      localAi: sectionEnabled("localAi"),
      fleet: sectionEnabled("fleet") && fleet.length > 0,
      hermesHosts: sectionEnabled("hermesHosts") && hermesHosts.length > 0,
      machine: sectionEnabled("machine"),
      media: sectionEnabled("media"),
      containers: sectionEnabled("containers")
    }
  }
  function moveCard(group, id, direction) {
    if (group === "ops") return settings.moveOps(id, direction)
    return settings.moveRight(id, direction, rightCardVisibility())
  }
  function finiteNum(value) { return typeof value === "number" && isFinite(value) }
  function sessionResourceLine(res, verbose) {
    var r = res || ({})
    var cpu = finiteNum(r.cpuPct) ? r.cpuPct.toFixed(1) + "%" : "—"
    var ram = finiteNum(r.rss) ? view.desk.bytes(r.rss) : "—"
    var procs = finiteNum(r.processes) ? String(r.processes) : "—"
    var gpu = finiteNum(r.gpuMemory) && r.gpuMemory > 0 ? view.desk.bytes(r.gpuMemory) : ""
    if (verbose) return "CPU " + cpu + "   ·   RAM " + ram + "   ·   " + procs + " PROCESSES" + (gpu ? "   ·   GPU " + gpu : "")
    return "cpu " + cpu + " · ram " + ram + " · " + procs + " proc" + (gpu ? " · gpu " + gpu : "")
  }
  // Room for the bar. The background layer ignores exclusion zones on purpose,
  // so the cards keep their own margin instead of drawing under it. The
  // wallpaper host fills these from the live bar; the top default is the
  // historical strip for a caller that does not.
  property int topInset: Math.round(40 * Style.fontScale)
  property int rightInset: 0
  property int bottomInset: 0
  property int leftInset: 0

  readonly property var snap: (desk && desk.snap) ? desk.snap : ({})
  readonly property bool privacyMode: !!(settings && settings.privacyMode)
  readonly property var machine: snap.machine || ({})
  readonly property var mprisPlayers: Mpris.players && Mpris.players.values ? Mpris.players.values : []
  function mediaIsProxy(player) {
    var dbus = String(player && player.dbusName || "").toLowerCase()
    var desktop = String(player && player.desktopEntry || "").toLowerCase()
    return dbus.indexOf("playerctld") !== -1 || desktop === "playerctld"
  }
  function mediaIdentity(player) {
    if (!player) return ""
    var dbus = String(player.dbusName || "").replace(/^org\.mpris\.MediaPlayer2\./, "").replace(/\.instance[0-9]+$/i, "")
    return view.desk.plainText(player.identity || player.desktopEntry || dbus, 64)
  }
  readonly property var mediaPlayer: {
    var list = view.mprisPlayers
    var playing = null, any = null, proxy = null
    for (var i = 0; i < list.length; i++) {
      var p = list[i]
      if (!p) continue
      if (view.mediaIsProxy(p)) { if (!proxy) proxy = p; continue }
      if (!any) any = p
      if (p.isPlaying && !playing) playing = p
    }
    return playing || any || proxy
  }

  readonly property var containers: snap.containers || ({})
  readonly property var ai: snap.ai || ({})
  readonly property var allSessions: ai.sessions || []
  readonly property var projects: ai.projects || []
  readonly property var sessions: !projectFilter ? allSessions : allSessions.filter(function(item) { return projectMatches(item) })
  readonly property int sessionQuietMs: Math.max(0, Number(settings.sessionQuietMinutes || 0)) * 60000
  // Resolved per provider so groupQuietSessions stays a pure function of data.
  readonly property var sessionGroupState: {
    var state = {}
    for (var i = 0; i < sessions.length; i++) {
      var provider = String(sessions[i].provider || "").toLowerCase()
      if (provider && state[provider] === undefined) state[provider] = settings.sessionGroupEnabled(provider)
    }
    return state
  }
  // What the SESSIONS card actually renders: every loud session as its own
  // card, each provider's quiet ones grouped into one.
  readonly property var displaySessions: groupQuietSessions(sessions, sessionGroupState, sessionQuietMs, 2, Number(snap.ts || Date.now()))
  // What the desk actually shows. A quiet session drops off unless its provider
  // was explicitly grouped, in which case the group card is the thing you asked
  // to keep. sessionIsQuiet already refuses to call a busy session quiet, or one
  // waiting on your answer or blocked, so this can never hide something that
  // needs you.
  readonly property var visibleSessions: {
    if (!settings.hideQuietSessions) return displaySessions
    var now = Number(snap.ts || Date.now()), result = []
    for (var i = 0; i < displaySessions.length; i++) {
      var item = displaySessions[i]
      if (item.grouped === true || !sessionIsQuiet(item, sessionQuietMs, now)) result.push(item)
    }
    return result
  }
  // "terminal" sort keeps every card and only changes the order: the ones a
  // click can reach first, then the supervisor-run workers. Each group holds
  // its existing recency order, so this regroups without reshuffling.
  readonly property var sortedSessions: {
    if (settings.sessionSort !== "terminal") return visibleSessions
    var reachable = [], workers = []
    for (var i = 0; i < visibleSessions.length; i++)
      (sessionReachable(visibleSessions[i]) ? reachable : workers).push(visibleSessions[i])
    return reachable.concat(workers)
  }
  readonly property int reachableSessionCount: {
    var total = 0
    for (var i = 0; i < visibleSessions.length; i++) if (sessionReachable(visibleSessions[i])) total++
    return total
  }
  readonly property int workerSessionCount: visibleSessions.length - reachableSessionCount
  // Never let the desk quietly under-report the machine: whatever the rule
  // drops is counted and named in the card hint.
  readonly property int hiddenQuietCount: displaySessions.length - visibleSessions.length
  readonly property int groupedSessionCount: {
    var total = 0
    for (var i = 0; i < displaySessions.length; i++)
      if (displaySessions[i].grouped === true) total += (displaySessions[i].members || []).length
    return total
  }
  // Counted whether or not the provider is currently grouped, because this is
  // what decides that the strip shows a chip to group or ungroup it at all.
  readonly property var quietProviderCounts: {
    var counts = {}, now = Number(snap.ts || Date.now())
    for (var i = 0; i < sessions.length; i++) {
      var provider = String(sessions[i].provider || "").toLowerCase()
      if (!provider || !sessionIsQuiet(sessions[i], sessionQuietMs, now)) continue
      counts[provider] = (counts[provider] || 0) + 1
    }
    return counts
  }
  // What the group chips are offering to group, grouped or not, so the SESSIONS
  // hint can report it in either state.
  readonly property int quietSessionCount: {
    var total = 0
    for (var i = 0; i < groupableProviders.length; i++) total += quietProviderCounts[groupableProviders[i]] || 0
    return total
  }
  // Grouping is a property of a provider, and a provider is named on its own
  // cards — not in the module strip, which is a list of the panes below it.
  // True where the toggle would do something: a provider with enough quiet
  // sessions to group. That set does not change when you group it (grouping does
  // not make a session less quiet), so the control never disappears under the
  // pointer and there is always a way back.
  function sessionGroupToggleable(provider) {
    var key = String(provider || "").toLowerCase()
    return !!key && groupableProviders.indexOf(key) >= 0
  }
  readonly property var groupableProviders: {
    var result = []
    for (var key in quietProviderCounts) if (quietProviderCounts[key] >= 2) result.push(key)
    return result.sort()
  }
  readonly property var activeNotificationProviders: {
    var result = []
    for (var i = 0; i < allSessions.length; i++) {
      var provider = String(allSessions[i].provider || "").toLowerCase()
      if (provider && result.indexOf(provider) < 0) result.push(provider)
    }
    return result
  }
  readonly property var changeProjects: {
    var result = projects.filter(function(item) { return !!item.changes && projectMatches(item) })
    return result.sort(function(a, b) {
      return Number(changeUnseen(b)) - Number(changeUnseen(a)) || Number((b.changes || {}).committedAt || 0) - Number((a.changes || {}).committedAt || 0)
    })
  }
  readonly property var attention: ai.attention || []
  readonly property var visibleAttention: {
    var source = attention, stamp = Number(snap.ts || Date.now())
    return source.filter(function(item) { return projectMatches(item) && settings.attentionVisible(attentionKey(item), stamp) })
  }
  readonly property var collisions: ai.collisions || []
  readonly property var visibleCollisions: collisions.filter(function(item) { return projectMatches(item) })
  readonly property var usage: (ai && ai.usage) ? ai.usage : ({})
  readonly property var fleet: (ai && Array.isArray(ai.fleet)) ? ai.fleet : ([])
  readonly property var hermesHosts: (ai && Array.isArray(ai.hermesHosts)) ? ai.hermesHosts : ([])
  readonly property int hermesApprovals: hermesHosts.reduce(function(sum, host) { return sum + (host.approvals || 0) }, 0)
  // "12m ago" for every row. Seconds, not a timestamp: the collector measured
  // the age on the remote host's own clock, so a skewed host cannot look fresh.
  function hermesAge(sec) {
    if (sec === null || sec === undefined) return "never"
    sec = Math.max(0, Math.floor(Number(sec) || 0))
    if (sec < 60) return sec + "s ago"
    if (sec < 3600) return Math.floor(sec / 60) + "m ago"
    if (sec < 86400) return Math.floor(sec / 3600) + "h ago"
    return Math.floor(sec / 86400) + "d ago"
  }
  readonly property int fleetNeedsYou: fleet.reduce(function(sum, host) { return sum + (host.needsYou || 0) }, 0)
  readonly property bool activityFilterActive: sectionEnabled("activity") && (activityCellFilter >= 0 || activityProviderFilter !== "")
  readonly property var visibleRecentTasks: {
    var rows = ai.recent || []
    if (projectFilter) rows = rows.filter(function(row) { return projectMatches(row) })
    var chosen = !activityFilterActive ? rows : rows.filter(function(row) {
      return (activityCellFilter < 0 || Number(row.activityCell) === activityCellFilter) &&
        (!activityProviderFilter || String(row.provider) === activityProviderFilter)
    })
    var query = String(promptSearch || "").trim().toLowerCase()
    if (query) chosen = chosen.filter(function(row) {
      return (String(row.text || "") + " " + String(row.project || "") + " " + String(row.provider || "")).toLowerCase().indexOf(query) >= 0
    })
    var limit = query || activityFilterActive ? 200 : 80
    // Sort BEFORE slicing. Slicing first dropped every pinned prompt older than
    // the newest 80 rows — which defeats the only reason to pin one.
    var sorted = chosen.slice().sort(function(a, b) {
      return Number(settings.promptPinned(promptKey(b))) - Number(settings.promptPinned(promptKey(a))) || Number(b.ts || 0) - Number(a.ts || 0)
    })
    return view.fairRecentWindow(sorted, limit, 6)
  }
  // Keep each provider's newest prompts in the default 80-row window so a
  // busy Claude week cannot hide OpenCode or Pi entirely.
  function fairRecentWindow(rows, limit, reserved) {
    limit = Number(limit) || 80
    reserved = Number(reserved) || 6
    if (!Array.isArray(rows) || limit <= 0) return []
    var out = [], included = {}
    function key(item) {
      return String(item.provider || "") + "\0" + String(item.ts || "") + "\0" + String(item.session || "") + "\0" + String(item.text || "").slice(0, 80)
    }
    var providers = []
    for (var i = 0; i < rows.length; i++) {
      var provider = String(rows[i].provider || "")
      if (provider && providers.indexOf(provider) < 0) providers.push(provider)
    }
    var per = Math.max(1, Math.min(reserved, Math.floor(limit / Math.max(1, providers.length))))
    for (var p = 0; p < providers.length; p++) {
      var taken = 0
      for (var i = 0; i < rows.length && taken < per && out.length < limit; i++) {
        if (String(rows[i].provider || "") !== providers[p]) continue
        var k = key(rows[i])
        if (included[k]) continue
        included[k] = true
        out.push(rows[i])
        taken++
      }
    }
    for (var j = 0; j < rows.length && out.length < limit; j++) {
      var rest = key(rows[j])
      if (included[rest]) continue
      included[rest] = true
      out.push(rows[j])
    }
    // Reservations choose membership, not display order. Keep the caller's
    // pinned-first / newest-first order and emit duplicate keys only once.
    return rows.filter(function(item) {
      var k = key(item)
      if (!included[k]) return false
      delete included[k]
      return true
    })
  }
  // Columns are fractions of the view, never constants: a fixed right column
  // wider than the space left of the screen edge ran clean off the desk.
  readonly property int rightColumnWidth: Math.round(Math.max(300, Math.min(0.28 * width, 560)))
  readonly property int pad: Math.round(Style.spacing.xl * density)
  readonly property int gap: Math.round(Style.spacing.lg * density)
  // Layout instrumentation — `omarchy-shell infomarchy geometry`. Widths the
  // layout actually settled on; read these before touching any constant.
  function geometryReport(): string {
    return JSON.stringify({
      source: service.source || "", reportHost: snap.host || "", sessionCount: allSessions.length, fleetCount: fleet.length, ageSeconds: ageSeconds,
      failures: service.failures || 0, stale: staleReport, lastSuccess: service.success || 0,
      view: width, gap: gap, pad: pad, fontScale: Style.fontScale,
      deskFontPercent: settings.deskFontPercent, cardTransparency: settings.cardTransparency,
      brightText: settings.brightText, captionPixels: deskFont.caption,
      rightColumnWidth: rightColumnWidth, rightColumn: rightColumn.width, rightColumnX: rightColumn.x,
      leftColumn: leftColumn.width,
      heatmaps: { columns: heatmapGrid.columns, width: heatmapGrid.width,
        activity: activityCard.width, github: githubCard.width, gitea: giteaCard.width },
      localAi: {
        card: localAiCard.width, cardX: localAiCard.x, body: localAiCard.bodyWidth, column: localAiColumn.width,
        selectorRow: selectorRow.width, selectorRowX: selectorRow.x, loadTagRight: loadTag.x + loadTag.width, loadTag: loadTag.width,
        gpuMeter: gpuMeter.width, gpuMeterX: gpuMeter.x,
        columnImplicit: localAiColumn.implicitWidth, provRow: provRow.width, provRowImplicit: provRow.implicitWidth,
        selectorRowImplicit: selectorRow.implicitWidth
      }
    })
  }
  readonly property int radius: Math.max(Style.cornerRadius, 0)
  readonly property real deskScale: settings.deskFontPercent / 100
  readonly property var deskFont: ({
    caption: Math.round(Style.font.caption * deskScale),
    bodySmall: Math.round(Style.font.bodySmall * deskScale),
    body: Math.round(Style.font.body * deskScale),
    subtitle: Math.round(Style.font.subtitle * deskScale)
  })
  readonly property color cardBg: Util.alpha(view.skinBackground, 1 - transparencySlider.percent / 100)
  readonly property color cardBorder: Util.alpha(view.desk.themeForeground, 0.14)
  readonly property color textDim: Util.alpha(view.desk.themeForeground, settings.brightText ? 1 : 0.62)
  readonly property color textFaint: Util.alpha(view.desk.themeForeground, settings.brightText ? 1 : 0.38)
  readonly property string mono: Style.resolvedFontFamily

  component PlainText: Text { textFormat: Text.PlainText }

  function sectionEnabled(id) { return view.settings.sectionEnabled(id) }
  // Collapse /home/<user> so a mount or slipped cwd cannot name the account.
  function displayPath(path) {
    var p = String(path || "")
    return privacyMode ? p.replace(/^\/home\/[^/]+/, "~") : p
  }
  // A terminal title is usually `user@host: /home/user/dir`, which names the
  // account, the machine and the home path in one line. Mask all three.
  function displayTitle(title) {
    var t = String(title || "")
    if (!privacyMode) return t
    return t.replace(/\/home\/[^\/\s]+/g, "~").replace(/[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/g, "user@host")
  }
  // Stream privacy: keep the first four words of a recent-task prompt (in the
  // 3 to 5 range), then a fixed mask so the rest of the ask and its length stay off
  // the desk. Four or fewer words pass through.
  function obfuscatePrompt(text) {
    var s = String(text || "").replace(/\s+/g, " ").trim()
    if (!s) return ""
    var words = s.split(" ")
    if (words.length <= 4) return s
    return words.slice(0, 4).join(" ") + " ···"
  }
  function displayPrompt(text) {
    return privacyMode ? obfuscatePrompt(text) : String(text || "")
  }
  // A topic is the top keywords lifted verbatim from recent prompts, so under
  // privacy it is dropped rather than shortened: keeping four words of it would
  // publish the distinctive part of the prompt the mask above just hid.
  function displayTopic(topic) {
    return privacyMode ? "" : String(topic || "")
  }
  // What a session with no recorded prompts can still say for itself. The old
  // fallback was the literal string "topic unavailable", which is the card
  // admitting it has nothing while the snapshot is holding the branch, the
  // worktree, the process count and the uptime. Facts beat an apology.
  // What a click will actually do, said on the card. A session with no window
  // and no reachable host cannot be jumped to at all: it was started by a
  // supervisor, has no controlling terminal, and its output goes down a pipe
  // to its parent. Saying so beats a card that silently ignores every click.
  // Can a click on this card land anywhere? The jump hint and the sort must
  // never disagree, so both read this.
  function sessionReachable(item) {
    var s = item || ({}), hosts = s.hosts || []
    if (s.window) return true
    return hosts.some(function(h) {
      if (!h) return false
      if (h.kind === "orca") return !!h.handle
      if (h.kind === "herdr") return true
      if (h.kind === "boomux") return !!h.shellId
      if (h.kind === "background") return !!h.attachId
      if (h.kind === "daemon") return !!h.attach
      return false
    })
  }
  function jumpHint(item) {
    var s = item || ({}), hosts = s.hosts || []
    var has = function(kind) { return hosts.some(function(h) { return h && h.kind === kind }) }
    if (s.window) return " · click jumps to the pane"
    if (hosts.some(function(h) { return h && h.kind === "orca" && h.handle })) return " · click opens its Orca tab"
    if (has("herdr")) return " · click opens its Herdr pane"
    if (hosts.some(function(h) { return h && h.kind === "boomux" && h.shellId })) return " · click opens its Boomux shell"
    if (hosts.some(function(h) { return h && h.kind === "background" && h.attachId })) return " · click attaches a terminal"
    if (hosts.some(function(h) { return h && h.kind === "daemon" && h.attach })) return " · click attaches a terminal"
    if (has("daemon")) return " · no terminal to jump to"
    return " · no terminal to jump to"
  }
  function sessionFactLine(item) {
    var s = item || ({}), parts = []
    var git = s.git || null
    if (git && git.branch && git.branch !== "(detached)") parts.push(git.branch)
    else if (s.worktreeId) parts.push("worktree " + String(s.worktreeId).slice(0, 8).toLowerCase())
    else if (git && git.branch) parts.push("detached head")
    if (git && git.dirty) parts.push(git.dirty + " changed")
    var res = s.resources || ({})
    if (res.processes) parts.push(res.processes + (res.processes === 1 ? " process" : " processes"))
    if (s.uptimeSec) parts.push("up " + view.desk.dur(s.uptimeSec))
    return parts.join("  ·  ")
  }
  function machineHint() {
    var up = "up " + view.desk.dur(view.machine.uptime)
    if (privacyMode) return "privacy · " + up
    return ((view.snap.user ? view.snap.user + "@" : "") + (view.snap.host || "")) + " · " + up
  }
  function wifiLabel(net) {
    var n = net || ({})
    if (!n.wireless) return "NET " + (n.dev || "—")
    return privacyMode ? "WIFI" : ("WIFI " + (n.ssid || ""))
  }
  function wanText() { return privacyMode ? "—" : (view.machine.externalIp || "—") }
  function attentionKey(item) { return String(item.provider || "") + ":" + String(item.pid || "") + ":" + String(item.attention || "") + ":" + String(item.attentionReason || "") }
  function promptKey(item) { return String(item.provider || "") + ":" + String(item.session || "") + ":" + String(item.ts || "") }
  function projectKey(item) { return String(item.repoRoot || item.repo || item.cwd || item.project || "") }
  function projectMatches(item) {
    if (!projectFilter) return true
    var key = projectKey(item)
    // History rows carry the agent's cwd, which may be a subdirectory of the
    // repository the filter was set from.
    return key === projectFilter || key.indexOf(projectFilter + "/") === 0
  }
  function projectTone(item) {
    return item.status === "blocked" ? view.desk.red : item.status === "running" ? view.desk.cyan : item.status === "behind" || item.status === "changed" ? view.desk.yellow : item.status === "unknown" ? view.textFaint : view.desk.green
  }
  function projectStatusLabel(item) {
    return item.status === "blocked" ? "BLOCKED" : item.status === "running" ? "ACTIVE" : item.status === "behind" ? "BEHIND" : item.status === "changed" ? "CHANGED" : item.status === "unknown" ? "NO REPO" : "HEALTHY"
  }
  function ciLabel(item) {
    var ci = item.ci || {}, state = String(ci.state || "unavailable")
    return state === "unavailable" ? "CI —" : "CI " + state.replace(/_/g, " ").toUpperCase() + (ci.stale ? " · STALE" : "")
  }
  function changeUnseen(item) { var change = item.changes || {}; return !!change.fingerprint && !settings.changeSeen(projectKey(item), change.fingerprint) }
  function sessionHostLabel(item) {
    return (item.hosts || []).map(function(host) { return String(host.label || host.kind || "") }).filter(Boolean).join(" · ")
  }
  function sessionHostDetail(item) {
    return (item.hosts || []).map(function(host) {
      // The tab handle is what the inspector can act on, and its short form is
      // what `orca terminal list` prints beside the tab title.
      if (host.kind === "daemon") return "run by " + String(host.owner || "a supervisor") + (host.attach ? " · attachable" : " · no terminal of its own")
      if (host.kind === "orca") return "Orca tab " + String(host.handle || "—").replace(/^term_/, "").slice(0, 8) + (host.worktree ? " · " + String(host.worktree) : "")
      if (host.kind === "boomux") return "Boomux shell " + String(host.shellId || "—").slice(0, 8) + " · run " + String(host.runId || "—").slice(0, 8)
      if (host.kind === "herdr") return "Herdr " + [host.workspaceId, host.tabId, host.paneId].filter(Boolean).join(" / ")
      if (host.kind === "tmux") return "tmux " + String(host.session || "?") + ":" + String(host.window || "?") + "." + String(host.pane || "?") + " · pane " + String(host.paneId || "—")
      return String(host.label || host.kind || "")
    }).filter(Boolean).join("   ·   ")
  }
  function changeSummary(item) {
    var change = item.changes || {}, parts = []
    if (change.count) parts.push(change.count + " file" + (change.count === 1 ? "" : "s"))
    if (change.staged) parts.push(change.staged + " staged")
    if (change.untracked) parts.push(change.untracked + " new")
    if (change.testFiles) parts.push(change.testFiles + " test")
    if (change.additions || change.deletions) parts.push("+" + (change.additions || 0) + "/−" + (change.deletions || 0))
    return parts.length ? parts.join(" · ") : "clean at " + (change.headShort || "HEAD")
  }
  function attentionPrimaryLabel(item) {
    if (!view.sessionReachable(item) && view.desk.canResume(item.provider, item.session)) return "RESUME"
    if (!view.sessionReachable(item) && view.desk.canOpenProject(item.cwd)) return "OPEN PROJECT"
    return item.attentionAction === "answer" ? "ANSWER" : item.attentionAction === "review" ? "REVIEW" : item.attentionAction === "resolve" ? "RESOLVE" : "FOCUS"
  }
  function activateAttention(item) {
    if (view.desk.focusSession(item)) { view.navigated(); return true }
    if (view.desk.canResume(item.provider, item.session) && view.desk.resumeSession(item.provider, item.session, item.cwd)) { view.navigated(); return true }
    if (view.desk.canOpenProject(item.cwd) && view.desk.openProject(item.cwd)) { view.navigated(); return true }
    return false
  }
  function usageWindowMs(label) { return /week|7-day/i.test(String(label || "")) ? 7 * 86400000 : /session|5-hour/i.test(String(label || "")) ? 5 * 3600000 : 0 }
  // The collector ships forecast from ai-ops.limitForecast (tested). The local
  // math stays only as a fallback for snapshots from an older collector.
  function usageProjection(limit) {
    if (limit && limit.forecast !== undefined) return limit.forecast === null ? null : Number(limit.forecast)
    var duration = usageWindowMs(limit.label || limit.title), remaining = Date.parse(limit.resetsAt || "") - Date.now(), elapsed = duration - remaining
    if (!duration || !isFinite(remaining) || remaining < 0 || elapsed < duration * 0.03) return null
    return Math.max(0, Number(limit.percent || 0) * duration / elapsed)
  }
  // Where EVEN PACE sits on a limit bar: the fraction of the window that has
  // already elapsed. A bar at 86% means nothing alone; 86% with 82% of the
  // week gone is "slightly ahead", and 86% with 20% gone is a different
  // problem. Measured from the snapshot's own clock so it moves with the data.
  // -1 means no marker: unknown window length, no reset time, a reset already
  // in the past, or a reset further out than the window (a stale reading).
  function usagePace(limit) {
    var duration = usageWindowMs((limit || ({})).label || (limit || ({})).title)
    var now = Number((snap && snap.ts) || Date.now())
    var remaining = Date.parse((limit || ({})).resetsAt || "") - now
    if (!duration || !isFinite(remaining) || remaining < 0 || remaining > duration) return -1
    return 1 - remaining / duration
  }
  // How far a limit is from even pace, in whole points: positive is AHEAD of
  // pace (spending faster than the window allows), negative is behind. null
  // when there is no pace to compare against.
  function usagePaceDelta(limit) {
    var pace = usagePace(limit)
    if (pace < 0) return null
    return Math.round((Number((limit || ({})).percent || 0) - pace) * 100)
  }
  // The label for a limit row. The percent and the pace delta live at the LEFT,
  // next to the name, because the right end of the card is where a covering
  // window, a crop or a narrow monitor cuts it off, and a bar with its number
  // cut away just looks full. Everything needed to read the row survives
  // losing the right half of it.
  function usageLimitLabel(limit) {
    var l = limit || ({}), delta = usagePaceDelta(l)
    var text = String(l.label || l.title || "") + "  " + Math.round((l.percent || 0) * 100) + "%"
    if (delta !== null) text += "  " + (delta > 0 ? "+" : "") + delta
    return text
  }
  // ---- grouping quiet sessions ------------------------------------------------
  // Grok Bot runs a whole roster inside one Electron process and the collector
  // expands it into one card per bot, so a nine-bot roster costs nine cards and
  // on its own trips `sessionFlow.dense` (> 8), shrinking every Claude and Codex
  // card on the desk. These four functions group the quiet ones back into a
  // single card. They are deliberately provider-agnostic and free of any `view.`
  // reference: the rule is "this provider fanned out and most of it is idle",
  // not "this is Grok Bot", and info-ui.test.ts runs them as plain functions.
  function sessionActivityAt(session) {
    if (!session) return 0
    // topicAt is the roster's own updatedAt for a bot and the last prompt for a
    // terminal agent; idleSince and startedAt are the fallbacks for providers
    // that report neither.
    return Number(session.topicAt || session.idleSince || session.startedAt || 0)
  }
  function sessionIsQuiet(session, quietMs, now) {
    if (!session) return false
    if (session.busy === true) return false
    // attentionSignal has three states and they are not the same kind of thing.
    // "waiting" is an agent blocked on your answer and "blocked" is a conflict,
    // crash or failure: both are requests, and a request does not expire, so
    // neither ever groups at any age. "done" — ready for review, or a bot
    // holding replies you have not read — is a notification, and a notification
    // nobody has looked at for a month has stopped being news, so it falls
    // through to the age test below like any other idle card. Nothing is lost
    // either way: ai.attention is built collector-side from the ungrouped list,
    // so NEXT ACTIONS and the alerts still carry every one of them.
    var attention = String(session.attention || "")
    if (attention === "waiting" || attention === "blocked") return false
    var window = Number(quietMs)
    if (!isFinite(window) || window <= 0) return true
    var at = sessionActivityAt(session)
    // No timestamp at all reads as long-idle rather than brand new.
    return !at || Number(now) - at >= window
  }
  // A group is rendered by the ordinary session delegate, so it has to look
  // like a session. Resources, pid and window come from the member that owns
  // them (attachGrokBotRoster gives the real counters to one bot and nulls the
  // rest), which makes the card report the app's true cost once instead of
  // nine times.
  function sessionGroupRow(provider, members) {
    var owner = null, newest = 0, review = 0
    for (var i = 0; i < members.length; i++) {
      var candidate = members[i]
      if (!owner && candidate.resources && candidate.resources.cpuPct !== null && candidate.resources.cpuPct !== undefined) owner = candidate
      var at = sessionActivityAt(candidate)
      if (at > newest) newest = at
      // Grouped-but-unseen is still counted and shown on the card, so a stale
      // notification is quieter than a card without being invisible.
      if (String(candidate.attention || "") === "done") review++
    }
    if (!owner) owner = members[0]
    return {
      grouped: true,
      provider: provider,
      members: members,
      owner: owner,
      review: review,
      name: owner.name || "",
      pid: owner.pid,
      window: owner.window || null,
      hosts: [],
      // Shaped, not bare: the pid line tests these against null and would
      // call toFixed on an undefined cpuPct if the owner carried no counters.
      resources: owner.resources || { cpuPct: null, rss: null, processes: null, gpuMemory: null },
      uptimeSec: Number(owner.uptimeSec || 0),
      startedAt: Number(owner.startedAt || 0),
      topicAt: newest,
      project: members.length + " quiet",
      topic: "",
      cwd: "", repoRoot: "", git: null, changes: null, ci: null,
      session: owner.session || "",
      sessionIds: [],
      attention: "", attentionReason: "", attentionAction: "", attentionDetail: ""
    }
  }
  function groupQuietSessions(list, groupedProviders, quietMs, minimum, now) {
    var rows = Array.isArray(list) ? list : []
    // Grouping one card into one card is a pure loss: it costs the reader a
    // click and saves no space.
    var floor = Math.max(2, Number(minimum) || 0)
    var quiet = {}
    for (var i = 0; i < rows.length; i++) {
      var provider = String((rows[i] || {}).provider || "").toLowerCase()
      if (!provider || !groupedProviders || groupedProviders[provider] !== true) continue
      if (!sessionIsQuiet(rows[i], quietMs, now)) continue
      if (!quiet[provider]) quiet[provider] = []
      quiet[provider].push(rows[i])
    }
    // A group is a taller card than its neighbours, and a Flow row is as tall as
    // the tallest card in it. Leave a group among the cards and every short card
    // sharing its row gets a band of dead space underneath, while the cards
    // after it wrap into a row that reads as leftovers. Every group therefore
    // goes at the end, in the order its provider first appears: the live cards
    // stay one uniform grid and the only overhang is at the bottom edge.
    var result = [], order = []
    for (var j = 0; j < rows.length; j++) {
      var row = rows[j], key = String((row || {}).provider || "").toLowerCase()
      var members = quiet[key]
      if (!members || members.length < floor) { result.push(row); continue }
      if (order.indexOf(key) < 0) order.push(key)
      if (members.indexOf(row) < 0) result.push(row)
    }
    for (var g = 0; g < order.length; g++) result.push(sessionGroupRow(order[g], quiet[order[g]]))
    return result
  }
  // Keyboard navigation walks what is on screen. The delegate compares its own
  // `index` against keyboardSessionIndex, so stepping through anything other
  // than the rendered list would put the highlight ring on the wrong card.
  function keyboardStep(delta) {
    if (!sortedSessions.length) { keyboardSessionIndex = -1; return }
    if (keyboardSessionIndex < 0 || keyboardSessionIndex >= sortedSessions.length) { keyboardSessionIndex = Number(delta) < 0 ? sortedSessions.length - 1 : 0; return }
    keyboardSessionIndex = (keyboardSessionIndex + Number(delta) + sortedSessions.length) % sortedSessions.length
  }
  function activateKeyboardSession() {
    var session = sortedSessions[keyboardSessionIndex]
    if (session && view.desk.focusSession(session)) view.navigated()
  }
  // inspectedSession/selectedPrompt hold a copy of the delegate's modelData from
  // click time. sessions is replaced on every 4s snapshot, so the drawer used to
  // freeze — showing stale CPU/git and offering FOCUS on an exited window.
  // Re-resolve against the current snapshot each tick and close it when the
  // session is gone.
  readonly property var liveInspectedSession: {
    var pinnedSession = inspectedSession
    if (!pinnedSession) return null
    // pid+provider stopped being unique when the Grok Bot roster began sharing
    // one process: inspecting the sixth bot re-resolved to the first on the
    // next tick. Match the session id too, and keep pid+provider as the
    // fallback for providers that report no id.
    var fallback = null
    for (var i = 0; i < sessions.length; i++) {
      if (sessions[i].pid !== pinnedSession.pid || sessions[i].provider !== pinnedSession.provider) continue
      if (String(sessions[i].session || "") === String(pinnedSession.session || "")) return sessions[i]
      if (!fallback) fallback = sessions[i]
    }
    return fallback
  }
  function toggleActivityCell(index) { activityCellFilter = activityCellFilter === index ? -1 : index }
  function toggleActivityProvider(provider) { activityProviderFilter = activityProviderFilter === provider ? "" : provider }
  function clearActivityFilter() { activityCellFilter = -1; activityProviderFilter = ""; githubCellFilter = -1; githubKindFilter = ""; view.giteaCellFilter = -1; view.giteaKindFilter = "" }
  readonly property var github: ai.github || ({})
  readonly property var githubKinds: ["commit", "pr", "review", "issue", "comment", "other"]
  readonly property bool githubFilterActive: sectionEnabled("github") && (githubCellFilter >= 0 || githubKindFilter !== "")
  function toggleGithubCell(index) { githubCellFilter = githubCellFilter === index ? -1 : index }
  function toggleGithubKind(kind) { githubKindFilter = githubKindFilter === kind ? "" : kind }
  function githubKindColor(kind) {
    switch (String(kind)) {
      case "commit": return desk.green
      case "pr": return desk.magenta
      case "review": return desk.cyan
      case "issue": return desk.yellow
      case "comment": return desk.blue
      default: return textDim
    }
  }
  function githubKindLabel(kind) {
    switch (String(kind)) {
      case "commit": return "commits"
      case "pr": return "PRs"
      case "review": return "reviews"
      case "issue": return "issues"
      case "comment": return "comments"
      case "other": return "other"
      default: return String(kind)
    }
  }
  function githubHint() {
    var c = github.counts || {}, parts = []
    for (var i = 0; i < githubKinds.length; i++) {
      var k = githubKinds[i]
      if (c[k] && (c[k].week > 0 || c[k].today > 0)) parts.push(githubKindLabel(k) + " " + c[k].today + "/" + c[k].week)
    }
    if (!parts.length) return privacyMode || !github.login ? "" : "@" + github.login
    return "today/week · " + parts.join(" · ")
  }
  // Why the GitHub grid is empty or behind, in the words the user needs.
  function githubStatus() {
    switch (String(github.state || "")) {
      case "missing": return "gh not installed · pacman -S github-cli"
      case "unauthenticated": return "gh not authenticated · run gh auth login"
      case "pending": return "fetching GitHub activity…"
      case "unavailable": return "GitHub unreachable · " + String(github.error || "fetch failed")
      case "stale": return "stale · " + String(github.error || "fetch failed") + " · cached rows"
      case "ok": return (privacyMode || !github.login ? "" : "@" + github.login + " · ") + (github.coverage === "partial" ? "filling older days · " : "") + "hover · click pins · red = now"
      default: return ""
    }
  }
  function githubFilterLabel() {
    var parts = []
    if (githubCellFilter >= 0) {
      var days = github.days || []
      var day = Math.floor(githubCellFilter / 24), hour = githubCellFilter % 24
      if (Number(days[day] || 0) > 0) parts.push(Qt.formatDate(new Date(days[day]), "ddd d MMM") + " " + (hour < 10 ? "0" : "") + hour + ":00")
    }
    if (githubKindFilter) parts.push(githubKindLabel(githubKindFilter))
    return parts.join(" · ")
  }
  readonly property var gitea: view.ai.gitea || ({})
  readonly property var giteaKinds: ["push", "pr", "review", "issue", "comment", "other"]
  readonly property bool giteaFilterActive: view.sectionEnabled("gitea") && (view.giteaCellFilter >= 0 || view.giteaKindFilter !== "")
  function toggleGiteaCell(index) { view.giteaCellFilter = view.giteaCellFilter === index ? -1 : index }
  function toggleGiteaKind(kind) { view.giteaKindFilter = view.giteaKindFilter === kind ? "" : kind }
  function giteaKindColor(kind) {
    switch (String(kind)) {
      case "push": return view.desk.green
      case "pr": return view.desk.magenta
      case "review": return view.desk.cyan
      case "issue": return view.desk.yellow
      case "comment": return view.desk.blue
      default: return view.textDim
    }
  }
  function giteaKindLabel(kind) {
    switch (String(kind)) {
      case "push": return "pushes"
      case "pr": return "PRs"
      case "review": return "reviews"
      case "issue": return "issues"
      case "comment": return "comments"
      case "other": return "other"
      default: return String(kind)
    }
  }
  function giteaHint() {
    var c = view.gitea.counts || {}, parts = []
    for (var i = 0; i < view.giteaKinds.length; i++) {
      var k = view.giteaKinds[i]
      if (c[k] && (c[k].week > 0 || c[k].today > 0)) parts.push(view.giteaKindLabel(k) + " " + c[k].today + "/" + c[k].week)
    }
    if (!parts.length) return privacyMode || !view.gitea.login ? "" : "@" + view.gitea.login
    return "today/week · " + parts.join(" · ")
  }
  // Why the Gitea grid is empty or behind, in the words the user needs.
  function giteaStatus() {
    switch (String(view.gitea.state || "")) {
      case "missing": return "Gitea not configured · run tea login add"
      case "unauthenticated": return "Gitea not authenticated · check tea login"
      case "configuration": return String(view.gitea.error || "check tea login")
      case "disabled": return "Gitea fetching disabled"
      case "pending": return "fetching Gitea activity…"
      case "unavailable": return "Gitea unreachable · " + String(view.gitea.error || "fetch failed")
      case "stale": return "stale · " + String(view.gitea.error || "fetch failed") + " · cached rows"
      case "ok": return (privacyMode || !view.gitea.login ? "" : "@" + view.gitea.login + " · ") + (view.gitea.coverage === "partial" ? "filling older days · " : "") + "hover · click pins · red = now"
      default: return ""
    }
  }
  function giteaFilterLabel() {
    var parts = []
    if (view.giteaCellFilter >= 0) {
      var days = view.gitea.days || []
      var day = Math.floor(view.giteaCellFilter / 24), hour = view.giteaCellFilter % 24
      if (Number(days[day] || 0) > 0) parts.push(Qt.formatDate(new Date(days[day]), "ddd d MMM") + " " + (hour < 10 ? "0" : "") + hour + ":00")
    }
    if (view.giteaKindFilter) parts.push(view.giteaKindLabel(view.giteaKindFilter))
    return parts.join(" · ")
  }
  function activityFilterLabel() {
    var parts = []
    if (activityCellFilter >= 0) {
      var days = (ai.heatmap || {}).days || []
      var day = Math.floor(activityCellFilter / 24), hour = activityCellFilter % 24
      var dt = new Date(days[day] || 0)
      if (Number(days[day] || 0) > 0) parts.push(Qt.formatDate(dt, "ddd d MMM") + " " + (hour < 10 ? "0" : "") + hour + ":00")
    }
    if (activityProviderFilter) parts.push(desk.providerLabel(activityProviderFilter))
    return parts.join(" · ")
  }

  // ---- reusable pieces -------------------------------------------------------
  component Card: Rectangle {
    id: card
    property string title: ""
    property string hint: ""
    property string moveId: ""
    property string sizeId: moveId
    readonly property real zoom: [80,120,140].indexOf(view.settings.cardSizes[sizeId]) >= 0 ? view.settings.cardSizes[sizeId] / 100 : 1
    property string moveGroup: "right"
    property string dragAxis: "vertical"
    property bool draggable: false
    property bool dragging: false
    property real dragOffsetX: 0
    property real dragOffsetY: 0
    property bool glow: false
    property color glowTone: view.desk.yellow
    default property alias content: body.data
    readonly property real bodyWidth: body.width
    color: view.cardBg
    border.color: view.cardBorder
    border.width: 1
    radius: view.radius
    z: card.dragging ? 50 : 0
    transform: Translate { x: card.dragOffsetX; y: card.dragOffsetY }
    Behavior on dragOffsetX {
      enabled: !card.dragging
      NumberAnimation { duration: 170; easing.type: Easing.OutBack }
    }
    Behavior on dragOffsetY {
      enabled: !card.dragging
      NumberAnimation { duration: 170; easing.type: Easing.OutBack }
    }
    Rectangle {
      anchors { fill: parent; margins: -3 }
      z: -1
      visible: card.glow
      color: "transparent"
      radius: card.radius + 3
      border.width: 2
      border.color: card.glowTone
      opacity: card.glow && card.visible ? view.wave(2400, 0.12, 0.42) : 0.42
    }
    implicitHeight: col.implicitHeight * card.zoom + view.pad * 2
    // Swallow clicks on card chrome so the overlay's click-outside-to-close
    // only fires on the real backdrop.
    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons; onClicked: function(m) { m.accepted = true } }
    ColumnLayout {
      id: col
      x: view.pad; y: view.pad
      width: Math.max(0, card.width - 2 * view.pad) / card.zoom
      height: Math.max(0, card.height - 2 * view.pad) / card.zoom
      scale: card.zoom
      transformOrigin: Item.TopLeft
      spacing: Style.spacing.md
      Item {
        id: cardHeader
        Layout.fillWidth: true
        implicitHeight: cardHeaderRow.implicitHeight
        visible: card.title !== ""
        RowLayout {
          id: cardHeaderRow
          anchors.fill: parent
          PlainText { visible: card.draggable; text: "⋮⋮"; color: card.dragging ? view.desk.cyan : view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall }
          PlainText { text: card.title; color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; font.letterSpacing: 1.5; font.bold: true }
          Item { Layout.fillWidth: true }
          // A non-fill item is never shrunk below its preferred width by the
          // layout, so a long hint would run past a half-width card; fill and
          // cap at the natural width instead, and elide when there is no room.
          PlainText { text: card.hint; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight; horizontalAlignment: Text.AlignRight; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.maximumWidth: implicitWidth }
        }
        MouseArea {
          anchors.fill: parent
          z: 2
          enabled: view.interactive && card.draggable
          hoverEnabled: true
          cursorShape: enabled ? (pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor) : Qt.ArrowCursor
          property real pressViewX: 0
          property real pressViewY: 0
          onPressed: function(mouse) {
            var pointer = mapToItem(view, mouse.x, mouse.y)
            pressViewX = pointer.x
            pressViewY = pointer.y
            card.dragging = true
            mouse.accepted = true
          }
          onPositionChanged: function(mouse) {
            if (!pressed) return
            var pointer = mapToItem(view, mouse.x, mouse.y)
            if (card.dragAxis === "horizontal") card.dragOffsetX = Math.max(-card.width * 0.7, Math.min(card.width * 0.7, pointer.x - pressViewX))
            else card.dragOffsetY = Math.max(-card.height * 0.7, Math.min(card.height * 0.7, pointer.y - pressViewY))
          }
          onReleased: function(mouse) {
            var offset = card.dragAxis === "horizontal" ? card.dragOffsetX : card.dragOffsetY
            var extent = card.dragAxis === "horizontal" ? card.width : card.height
            var threshold = Math.min(extent * 0.24, Math.round(46 * Style.fontScale))
            if (Math.abs(offset) >= threshold) {
              view.moveCard(card.moveGroup, card.moveId, offset > 0 ? 1 : -1)
            }
            card.dragging = false
            card.dragOffsetX = 0
            card.dragOffsetY = 0
            mouse.accepted = true
          }
          onCanceled: { card.dragging = false; card.dragOffsetX = 0; card.dragOffsetY = 0 }
        }
      }
      Item {
        id: body
        clip: true
        Layout.fillWidth: true
        Layout.fillHeight: true
        // Flexible cards such as Recent Tasks intentionally size their children
        // from this item. Only use a sole content item's implicit size here, so
        // that parent-sized children cannot form an implicit-height loop.
        implicitHeight: children.length === 1 ? Number(children[0].implicitHeight || 0) : 0
      }
    }
  }

  // One 7×24 hour grid with its tooltip and legend. ACTIVITY and GITHUB share
  // it; the host decides what a kind is, what colour it gets, and what a click
  // means. `kindFiltersCells` recolours the grid to the selected kind alone.
  component HeatPanel: Item {
    id: panel
    property var cells: []
    property var days: []
    property real startTs: 0
    property var kinds: []
    property var colorFor: function(kind) { return view.desk.providerColor(kind) }
    property var labelFor: function(kind) { return view.desk.providerLabel(kind) }
    property string unit: "prompts"
    property bool showRepos: false
    property bool kindFiltersCells: false
    property int selectedCell: -1
    property string selectedKind: ""
    property bool filterActive: false
    property string filterLabel: ""
    property string idleStatus: "hover · click filters tasks · red = now"
    property string hoverStatus: "click to filter tasks"
    property string emptyText: ""
    // A pinned cell keeps its full breakdown in the status line (GitHub has no
    // list to filter, so the pin is the detail view).
    property bool pinnedBreakdown: false
    signal cellClicked(int index)
    signal kindClicked(string kind)
    signal clearClicked()
    width: parent ? parent.width : 400
    implicitHeight: heat.height + Style.spacing.md + legend.implicitHeight
    function dayTs(index) { return days[index] || (startTs + index * 86400000) }
    function cellCount(cell) {
      if (kindFiltersCells && selectedKind) return Number((cell[1] || {})[selectedKind] || 0)
      return Number(cell[0] || 0)
    }
    function cellLabel(index) {
      if (index < 0) return ""
      var c = cells[index] || [0, {}, {}], d = Math.floor(index / 24), h = index % 24
      var dt = new Date(dayTs(d)), parts = []
      for (var k in c[1]) parts.push(labelFor(k) + " " + c[1][k])
      var label = Qt.formatDate(dt, "ddd d MMM") + " " + (h < 10 ? "0" : "") + h + ":00 · " + c[0] + " " + unit + (parts.length ? " · " + parts.join(" · ") : "")
      if (showRepos && c[2]) {
        var repos = []
        for (var r in c[2]) repos.push([r, c[2][r]])
        repos.sort(function(a, b) { return b[1] - a[1] })
        var names = repos.slice(0, 3).map(function(entry) { return String(entry[0]).replace(/^[^/]*\//, "") })
        if (names.length) label += " · " + names.join(", ") + (repos.length > 3 ? " +" + (repos.length - 3) : "")
      }
      return label
    }
    readonly property bool hasData: {
      for (var i = 0; i < cells.length; i++) if (Number((cells[i] || [0])[0]) > 0) return true
      return false
    }
    Canvas {
      id: heat
      width: parent.width
      height: 7 * Math.max(Math.round(13 * Style.fontScale), view.deskFont.caption + 2)
      Connections { target: view; function onDeskFontChanged() { heat.requestPaint() } function onTextFaintChanged() { heat.requestPaint() } }
      property int hoverIdx: -1
      Connections { target: panel; function onCellsChanged() { heat.requestPaint() } function onSelectedCellChanged() { heat.requestPaint() } function onSelectedKindChanged() { heat.requestPaint() } }
      Connections { target: view.desk; function onGreenChanged() { heat.requestPaint() } function onThemeForegroundChanged() { heat.requestPaint() } }
      onPaint: {
        var ctx = getContext("2d"); ctx.reset()
        var labelW = Math.round(34 * Style.fontScale)
        var cw = (width - labelW) / 24, ch = height / 7
        var cells = panel.cells
        var maxN = 1
        for (var i = 0; i < cells.length; i++) { var count = panel.cellCount(cells[i] || [0, {}]); if (count > maxN) maxN = count }
        ctx.font = view.deskFont.caption + "px \"" + view.mono + "\""
        ctx.textBaseline = "middle"
        var dayNames = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]
        for (var d = 0; d < 7; d++) {
          var dt = new Date(panel.dayTs(d))
          ctx.fillStyle = Qt.rgba(view.textFaint.r, view.textFaint.g, view.textFaint.b, view.textFaint.a)
          ctx.fillText(dayNames[dt.getDay()], 0, d * ch + ch / 2)
          for (var h = 0; h < 24; h++) {
            var idx = d * 24 + h
            var c = cells[idx] || [0, {}]
            var n = panel.cellCount(c), x = labelW + h * cw, y = d * ch
            var base = view.desk.themeForeground
            ctx.fillStyle = Qt.rgba(base.r, base.g, base.b, 0.05)
            ctx.fillRect(x + 1, y + 1, cw - 2, ch - 2)
            if (n > 0) {
              // dominant kind colours the cell; intensity = count
              var best = "", bn = 0
              if (panel.kindFiltersCells && panel.selectedKind) best = panel.selectedKind
              else for (var k in c[1]) if (c[1][k] > bn) { bn = c[1][k]; best = k }
              var col = panel.colorFor(best)
              var a = 0.25 + 0.75 * Math.min(1, n / maxN)
              ctx.fillStyle = Qt.rgba(col.r, col.g, col.b, a)
              ctx.fillRect(x + 1, y + 1, cw - 2, ch - 2)
            }
            if (idx === panel.selectedCell) {
              var selected = panel.selectedKind ? panel.colorFor(panel.selectedKind) : view.desk.themeForeground
              ctx.strokeStyle = Qt.rgba(selected.r, selected.g, selected.b, 1)
              ctx.lineWidth = 2; ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2)
            } else if (idx === hoverIdx) {
              ctx.strokeStyle = Qt.rgba(base.r, base.g, base.b, 0.9)
              ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, cw - 1, ch - 1)
            }
          }
        }
        // "now" marker
        var nowD = new Date(), nd = -1
        for (var di = 0; di < 7; di++) {
          var markerDay = new Date(panel.dayTs(di))
          if (markerDay.getFullYear() === nowD.getFullYear() && markerDay.getMonth() === nowD.getMonth() && markerDay.getDate() === nowD.getDate()) { nd = di; break }
        }
        if (nd >= 0 && nd < 7) {
          var nx = labelW + (nowD.getHours() + nowD.getMinutes() / 60) * cw
          ctx.strokeStyle = Qt.rgba(view.desk.red.r, view.desk.red.g, view.desk.red.b, 0.8)
          ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(nx, nd * ch); ctx.lineTo(nx, nd * ch + ch); ctx.stroke()
        }
      }
      MouseArea {
        id: heatMouse
        property real pointerX: 0
        property real pointerY: 0
        anchors.fill: parent; hoverEnabled: true; enabled: view.interactive
        cursorShape: heat.hoverIdx >= 0 ? Qt.PointingHandCursor : Qt.ArrowCursor
        onPositionChanged: function(m) {
          pointerX = m.x; pointerY = m.y
          var labelW = Math.round(34 * Style.fontScale)
          var cw = (heat.width - labelW) / 24, ch = heat.height / 7
          var h = Math.floor((m.x - labelW) / cw), d = Math.floor(m.y / ch)
          heat.hoverIdx = (h >= 0 && h < 24 && d >= 0 && d < 7) ? d * 24 + h : -1
          heat.requestPaint()
        }
        onExited: { heat.hoverIdx = -1; heat.requestPaint() }
        onClicked: if (heat.hoverIdx >= 0) panel.cellClicked(heat.hoverIdx)
      }
      PlainText {
        anchors.centerIn: parent
        visible: !panel.hasData && panel.emptyText !== ""
        text: panel.emptyText
        color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption
      }
      Rectangle {
        id: heatTooltip
        z: 20
        visible: heat.hoverIdx >= 0
        width: Math.min(implicitWidth, heat.width - Style.spacing.md * 2)
        implicitWidth: heatTooltipText.implicitWidth + Style.spacing.lg * 2
        height: heatTooltipText.implicitHeight + Style.spacing.md * 2
        x: Math.max(0, Math.min(heat.width - width, heatMouse.pointerX + 14))
        y: Math.max(0, Math.min(heat.height - height, heatMouse.pointerY - height - 10))
        radius: view.radius
        color: Util.alpha(view.desk.themeBackground, 0.96)
        border.color: Util.alpha(view.desk.themeForeground, 0.55)
        border.width: 1
        PlainText {
          id: heatTooltipText
          anchors.centerIn: parent
          width: Math.min(implicitWidth, heat.width - Style.spacing.xl * 2)
          text: panel.cellLabel(heat.hoverIdx)
          color: view.desk.themeForeground
          font.family: view.mono
          font.pixelSize: view.deskFont.caption
          elide: Text.ElideRight
        }
      }
    }
    ColumnLayout {
      id: legend
      anchors { top: heat.bottom; topMargin: Style.spacing.md; left: parent.left; right: parent.right }
      spacing: Style.spacing.xs
      Flow {
        id: legendChips
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        spacing: Style.spacing.sm
        Repeater {
          model: panel.kinds
          delegate: Rectangle {
            id: kindChip
            required property string modelData
            readonly property bool selected: panel.selectedKind === modelData
            readonly property color tone: panel.colorFor(modelData)
            implicitWidth: kindChipRow.implicitWidth + Style.spacing.sm * 2
            implicitHeight: kindChipRow.implicitHeight + Style.spacing.xs * 2
            radius: view.radius
            color: selected ? Util.alpha(tone, 0.16) : "transparent"
            border.color: selected ? Util.alpha(tone, 0.8) : "transparent"
            border.width: selected ? 1 : 0
            opacity: panel.selectedKind && !selected ? 0.34 : 1
            RowLayout {
              id: kindChipRow
              anchors.centerIn: parent
              spacing: Style.spacing.xs
              Rectangle { width: 8; height: 8; radius: 2; color: kindChip.tone }
              PlainText { text: panel.labelFor(kindChip.modelData); color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
            }
            MouseArea {
              anchors.fill: parent
              enabled: view.interactive
              cursorShape: Qt.PointingHandCursor
              onClicked: panel.kindClicked(kindChip.modelData)
            }
          }
        }
      }
      PlainText {
        id: heatStatus
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        horizontalAlignment: Text.AlignRight
        elide: Text.ElideRight
        text: {
          if (heat.hoverIdx >= 0) return panel.hoverStatus
          if (!panel.filterActive) return panel.idleStatus
          if (panel.pinnedBreakdown && panel.selectedCell >= 0) return "pinned · " + panel.cellLabel(panel.selectedCell) + (panel.selectedKind ? " · " + panel.labelFor(panel.selectedKind) : "") + " · clear"
          return "filtered · " + panel.filterLabel + " · clear"
        }
        color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption
        MouseArea {
          anchors.fill: parent
          enabled: view.interactive && panel.filterActive && heat.hoverIdx < 0
          cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
          onClicked: panel.clearClicked()
        }
      }
    }
  }

  component Meter: Item {
    property string label: ""
    property string value: ""
    property real fraction: 0
    // Where even pace would be, 0..1, or -1 for no marker (see usagePace).
    property real pace: -1
    property color tone: Commons.Color.accent
    implicitHeight: mrow.implicitHeight + bar.height + Style.spacing.xs
    width: parent ? parent.width : 200
    RowLayout {
      id: mrow
      width: parent.width
      PlainText { text: label; color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; elide: Text.ElideRight; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.maximumWidth: Math.round(parent.width * 0.55) }
      Item { Layout.fillWidth: true; Layout.minimumWidth: Style.spacing.sm }
      PlainText { text: value; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; elide: Text.ElideRight; horizontalAlignment: Text.AlignRight; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.maximumWidth: Math.round(parent.width * 0.7) }
    }
    Rectangle {
      id: bar
      anchors { top: mrow.bottom; topMargin: Style.spacing.xs; left: parent.left; right: parent.right }
      height: Math.max(3, Math.round(4 * Style.fontScale))
      radius: height / 2
      color: Util.alpha(view.desk.themeForeground, 0.10)
      Rectangle {
        width: parent.width * Math.max(0, Math.min(1, fraction))
        height: parent.height; radius: parent.radius; color: tone
        Behavior on width { NumberAnimation { duration: 400; easing.type: Easing.OutCubic } }
      }
      // The even-pace marker. Drawn over the fill, so it reads against both a
      // bar that is behind pace (tick beyond the fill) and one that is ahead
      // of it (tick inside the fill). It stands a pixel or two proud of the
      // track so it is visible on a full bar, where there is no track to see.
      Rectangle {
        objectName: "paceTick"
        visible: pace >= 0 && pace <= 1
        width: 2
        height: parent.height + 4
        y: -2
        x: Math.round(parent.width * Math.max(0, Math.min(1, pace))) - width / 2
        radius: 1
        color: Util.alpha(view.desk.themeForeground, 0.95)
        z: 2
      }
    }
  }

  component Tag: Rectangle {
    property string text: ""
    property color tone: Commons.Color.accent
    color: Util.alpha(tone, 0.18)
    border.color: Util.alpha(tone, 0.5)
    border.width: 1
    radius: view.radius
    clip: true
    implicitWidth: tl.implicitWidth + Style.spacing.md * 2
    implicitHeight: tl.implicitHeight + Style.spacing.xs * 2
    // Width is bound so a layout-squeezed Tag elides instead of painting past its border.
    PlainText { id: tl; anchors.centerIn: parent; width: Math.max(0, parent.width - Style.spacing.md * 2); text: parent.text; color: tone; font.family: view.mono; font.pixelSize: Style.font.caption; font.bold: true; elide: Text.ElideRight }
  }

  component WorkButton: Tag {
    signal chosen()
    tone: view.desk.themeForeground
    opacity: enabled ? (hit.containsMouse ? 1 : 0.87) : 0.35
    MouseArea {
      id: hit
      anchors.fill: parent
      cursorShape: Qt.PointingHandCursor
      hoverEnabled: true
      onClicked: parent.chosen()
    }
  }
  component WorkText: PlainText {
    color: view.desk.themeForeground
    font.family: view.mono
    font.pixelSize: Style.font.bodySmall
    elide: Text.ElideRight
    Layout.minimumWidth: 0
  }
  MouseArea {
    z: 119
    anchors.fill: parent
    visible: view.workOpen
    acceptedButtons: Qt.AllButtons
    onClicked: view.workOpen = false
  }
  Rectangle {
    id: workPanel
    objectName: "workPanel"
    z: 120
    visible: view.workOpen && !view.settings.presenting
    anchors.centerIn: parent
    width: Math.min(parent.width - 4 * view.gap, 1220 * Style.fontScale)
    height: Math.min(parent.height - 4 * view.gap, 650 * Style.fontScale)
    color: view.skinBackground
    border.color: view.desk.cyan
    radius: view.radius
    property string tab: "Live"
    property int slot: 1
    readonly property string profile: "layout" + slot
    readonly property var samples: view.service.samples || []
    readonly property real peak: (samples || []).reduce(function(n,s) { return Math.max(n,s.peak) }, 1)
    readonly property var today: new Date(view.clockMs).setHours(0,0,0,0)
    readonly property var done: (view.service.completions || []).filter(function(c) { return c.at >= workPanel.today })
    readonly property var rows: {
      var list = view.allSessions
      if (tab === "Tasks") return view.ai.tasks || []
      if (tab === "Completed") return done
      if (tab === "Projects") return view.ai.projects || []
      if (tab === "Fleet") return view.fleet
      if (tab === "Waiting") return list.filter(function(s) { return s.attention === "waiting" || s.attention === "blocked" })
      if (tab === "Stalled") return list.filter(function(s) { return s.stale })
      if (tab === "History") return samples.slice().reverse().map(function(bucket) {
        return { state: "hourly", at: bucket.at, title: bucket.peak + " peak sessions    ·    " + bucket.requests + " peak requests    ·    " + bucket.completed + " completions" }
      })
      return list
    }
    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons }
    ColumnLayout {
      anchors { fill: parent; margins: Style.spacing.xl }
      spacing: Style.spacing.md
      RowLayout {
        Layout.fillWidth: true
        spacing: Style.spacing.xl
        WorkText { text: "WORK   /   " + view.sourceLabel; font.bold: true; color: view.desk.cyan }
        WorkText { Layout.fillWidth: true; text: view.healthText; color: view.staleReport ? view.desk.red : view.desk.green }
        WorkButton { text: "RETRY"; onChosen: view.desk.hardRefresh() }
        WorkButton { text: "COPY DIAGNOSTICS"; onChosen: view.desk.copyText(view.diagnostics()) }
        WorkButton { text: "PRESENT"; onChosen: { view.closeModals(); view.settings.present(true) } }
        WorkButton { text: "CLOSE"; onChosen: view.workOpen = false }
      }
      WorkText {
        Layout.fillWidth: true
        text: "PROBES " + (view.ai.probesMs || 0) + " ms    HISTORY " + (view.ai.historyMs || 0) + " ms    FAILURES " + (view.service.totalFailures || 0)
          + "    WEB " + (!view.settings.webEnabled ? "off" : view.settings.webReady ? "ready" : view.settings.webStatusText || "starting")
          + "    ACTIVE LINKS " + (view.service.viewers || 0) + "    " + (view.desk.error || "")
      }
      WorkText { Layout.fillWidth: true; color: view.textDim; text: view.integrationSummary }
      WorkText {
        Layout.fillWidth: true
        color: view.textDim
        text: Object.keys(view.ai.probes || {}).map(function(key) {
          var probe = view.ai.probes[key]
          return key + " " + probe.ms + "ms" + (probe.failures ? " (" + probe.failures + " failed)" : "")
        }).join("   ·   ")
      }
      RowLayout {
        Layout.fillWidth: true
        Repeater {
          model: ["Live", "Waiting", "Stalled", "Tasks", "Completed", "Projects", "Fleet", "History", "Layout"]
          delegate: WorkButton {
            required property string modelData
            text: modelData.toUpperCase()
            tone: modelData === workPanel.tab ? view.desk.cyan : view.desk.themeForeground
            onChosen: workPanel.tab = modelData
          }
        }
      }
      Rectangle { Layout.fillWidth: true; height: 1; color: view.cardBorder }
      Item {
        Layout.fillWidth: true
        Layout.fillHeight: true
        visible: workPanel.tab !== "Layout"
        ListView {
          anchors.fill: parent
          clip: true
          model: workPanel.rows
          spacing: 2
          delegate: Rectangle {
            id: taskRow
            required property var modelData
            required property int index
            width: ListView.view.width
            height: Style.font.body * 2
            readonly property var entry: modelData
            readonly property string state: workPanel.tab === "Fleet" ? (entry.ok ? "online" : "offline")
              : workPanel.tab === "Completed" ? "done" : String(entry.taskState || entry.state || entry.status || entry.branch || (entry.pid ? entry.attention || (entry.busy ? "working" : "idle") : "project"))
            readonly property var target: entry.pid ? entry : view.allSessions.find(function(s) {
              return (entry.session && entry.session === s.session) || (entry.repoRoot && entry.repoRoot === s.repoRoot)
            })
            color: taskHit.containsMouse ? view.cardBorder : Util.alpha(view.desk.themeForeground, index % 2 ? 0.07 : 0.03)
            RowLayout {
              anchors { fill: parent; leftMargin: view.gap; rightMargin: view.gap }
              WorkText { Layout.preferredWidth: 128 * Style.fontScale; text: taskRow.state.toUpperCase()
                color: ["blocked","waiting","stalled","offline"].indexOf(taskRow.state) >= 0 ? view.desk.yellow : view.desk.green }
              WorkText { Layout.preferredWidth: 105 * Style.fontScale; text: String(taskRow.entry.provider || taskRow.entry.label || taskRow.entry.host || "") }
              WorkText {
                Layout.fillWidth: true
                text: view.privacyMode ? "Details hidden" : workPanel.tab === "Fleet" ? view.fleetSummary(taskRow.entry)
                  : [taskRow.entry.project || taskRow.entry.repoRoot || taskRow.entry.name, taskRow.entry.title || taskRow.entry.topic || taskRow.entry.attentionReason].filter(Boolean).join("   ·   ")
              }
              WorkText { text: taskRow.entry.at ? view.desk.ago(taskRow.entry.at) : taskRow.target ? "OPEN  ›" : "" }
            }
            MouseArea {
              id: taskHit
              anchors.fill: parent
              enabled: !!taskRow.target
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: {
                view.workOpen = false
                if (view.desk.focusSession(taskRow.target)) view.navigated()
                else view.inspectedSession = taskRow.target
              }
            }
          }
        }
        WorkText {
          anchors.centerIn: parent
          visible: !workPanel.rows.length
          text: workPanel.tab === "Tasks" ? "No recorded Claude tasks or Codex goals" : workPanel.tab === "Fleet" ? "Add trusted SSH aliases with INFOMARCHY_FLEET_HOSTS" : "No matching work"
        }
      }
      ColumnLayout {
        Layout.fillWidth: true
        Layout.fillHeight: true
        visible: workPanel.tab === "Layout"
        spacing: Style.spacing.lg
        RowLayout {
          WorkText { text: "SKIN    " }
          Repeater {
            model: ["theme", "midnight", "graphite", "forest"]
            delegate: WorkButton {
              required property string modelData
              text: (view.settings.skin === modelData ? "● " : "") + modelData.toUpperCase()
              HoverHandler { onHoveredChanged: view.previewSkin = hovered ? parent.modelData : "" }
              onChosen: view.settings.setLook("skin", modelData)
            }
          }
          WorkText { text: "    DENSITY    " }
          Repeater {
            model: ["compact", "comfortable", "expanded"]
            delegate: WorkButton {
              required property string modelData
              text: (view.settings.density === modelData ? "● " : "") + modelData.toUpperCase()
              onChosen: view.settings.setLook("density", modelData)
            }
          }
        }
        WorkText { text: "CARD SIZE   /   Click a card to cycle 80%, 100%, 120%, 140%" }
        GridLayout {
          columns: 4
          Layout.fillWidth: true
          Repeater {
            model: view.settings.definitions
            delegate: WorkButton {
              required property var modelData
              Layout.fillWidth: true
              text: modelData.label + "   " + (view.settings.cardSizes[modelData.id] || 100) + "%"
              onChosen: view.settings.resizeCard(modelData.id)
            }
          }
        }
        RowLayout {
          WorkText { text: "PROFILE    " }
          Repeater {
            model: 3
            delegate: WorkButton {
              required property int index
              text: (workPanel.slot === index + 1 ? "● " : "") + (index + 1)
              onChosen: workPanel.slot = index + 1
            }
          }
          WorkButton { text: "SAVE LAYOUT"; onChosen: view.settings.saveLayout(workPanel.profile) }
          WorkButton { text: "APPLY"; enabled: !!view.settings.profiles[workPanel.profile]; onChosen: view.settings.loadLayout(workPanel.profile) }
          WorkButton { text: "RESET DISPLAY"; onChosen: view.settings.resetDisplay() }
        }
        Item { Layout.fillHeight: true }
      }
      WorkText { text: "HOURLY PEAK SESSIONS   /   LAST 7 DAYS     ·     " + workPanel.done.length + " OBSERVED COMPLETIONS TODAY" }
      Row {
        Layout.fillWidth: true
        Layout.preferredHeight: 38 * Style.fontScale
        spacing: 1
        Repeater {
          model: workPanel.samples
          delegate: Rectangle {
            required property var modelData
            width: Math.max(1, parent.width / Math.max(1, workPanel.samples.length) - 1)
            height: Math.max(2, parent.height * modelData.peak / workPanel.peak)
            y: parent.height - height
            color: modelData.requests ? view.desk.yellow : view.desk.cyan
          }
        }
      }
      WorkText { Layout.fillWidth: true; color: view.textDim; text: "Yellow marks hours with requests.   ·   Click a live row to focus its terminal or inspect it.   ·   SSH source setup is in the installation guide." }
    }
  }
  Rectangle {
    anchors.fill: parent
    visible: view.settings.presenting
    z: 999
    color: view.skinBackground
    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons }
    Column {
      anchors.centerIn: parent
      spacing: Style.spacing.xl
      WorkText { text: "PRESENTATION   /   INFOMARCHY"; color: view.desk.cyan; font.bold: true }
      WorkText { text: view.allSessions.length + " sessions    ·    " + (view.ai.attention || []).length + " requests    ·    " + (view.ai.projects || []).length + " projects"; font.pixelSize: Style.font.subtitle }
      WorkButton { text: "END PRESENTATION   ·   KEEP PRIVACY ON"; onChosen: view.settings.present(false) }
    }
  }

  component PowerToggle: Item {
    id: tog
    property bool lit: false
    property bool busy: false
    implicitWidth: Math.round(40 * Style.fontScale)
    implicitHeight: Math.round(18 * Style.fontScale)
    Rectangle {
      anchors.fill: parent
      radius: height / 2
      color: Util.alpha(tog.lit ? view.desk.green : view.desk.themeForeground, tog.lit ? 0.22 : 0.08)
      border.width: 1
      border.color: Util.alpha(tog.lit ? view.desk.green : view.desk.themeForeground, tog.lit ? 0.65 : 0.28)
      Rectangle {
        width: parent.height - 4
        height: width
        radius: width / 2
        y: 2
        x: tog.lit ? parent.width - width - 2 : 2
        color: tog.busy ? view.textFaint : (tog.lit ? view.desk.green : view.textDim)
        Behavior on x { NumberAnimation { duration: 120; easing.type: Easing.OutCubic } }
      }
    }
  }

  // A labelled row in ABOUT that opens one of the plugin's own two addresses.
  component AboutLink: Rectangle {
    id: aboutLink
    property string label: ""
    property string url: ""
    property string caption: ""
    Layout.fillWidth: true
    implicitHeight: linkRow.implicitHeight + Style.spacing.sm * 2
    radius: view.radius
    color: linkHover.containsMouse ? Util.alpha(view.desk.themeForeground, 0.10) : "transparent"
    border.color: Util.alpha(view.desk.themeForeground, linkHover.containsMouse ? 0.5 : 0.25)
    border.width: 1
    RowLayout {
      id: linkRow
      anchors { fill: parent; leftMargin: Style.spacing.md; rightMargin: Style.spacing.md; topMargin: Style.spacing.sm; bottomMargin: Style.spacing.sm }
      spacing: Style.spacing.md
      PlainText { text: aboutLink.label; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; font.bold: true; Layout.preferredWidth: Math.round(90 * Style.fontScale) }
      PlainText { Layout.fillWidth: true; text: aboutLink.caption; color: view.desk.blue; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
      PlainText { text: "↗"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
    }
    MouseArea {
      id: linkHover
      anchors.fill: parent
      hoverEnabled: true
      cursorShape: Qt.PointingHandCursor
      onClicked: view.desk.openUrl(aboutLink.url)
    }
  }

  component SectionChip: Rectangle {
    id: sectionChip
    required property var section
    readonly property bool selected: view.settings.sectionEnabled(section.id)
    readonly property bool needsAttention: section.id === "needs" && view.visibleAttention.length > 0
    color: Util.alpha(selected ? view.desk.green : view.desk.themeForeground, selected ? 0.13 : 0.035)
    border.color: Util.alpha(selected ? view.desk.green : view.desk.themeForeground, selected ? 0.45 : 0.13)
    border.width: 1
    opacity: sectionChip.needsAttention && sectionChip.visible ? view.wave(2400, 0.72, 1) : 1
    radius: view.radius
    implicitWidth: sectionLabel.implicitWidth + Style.spacing.lg * 2
    implicitHeight: sectionLabel.implicitHeight + Style.spacing.xs * 2
    PlainText {
      id: sectionLabel
      anchors.centerIn: parent
      text: (parent.selected ? "● " : "○ ") + parent.section.label
      color: parent.selected ? view.textDim : view.textFaint
      font.family: view.mono
      font.pixelSize: view.deskFont.caption
      font.bold: parent.selected
    }
    MouseArea {
      anchors.fill: parent
      enabled: view.interactive
      cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
      onClicked: view.settings.toggleSection(parent.section.id)
    }
  }

  // hover mode: the band reserved for the bar is the top edge. It overlaps
  // the strip by a couple of pixels so the pointer can move onto a chip
  // without the row closing in the gap. HoverHandler takes no clicks, so
  // the wallpaper gestures underneath still receive them.
  Item {
    id: stripEdge
    anchors { top: parent.top; left: parent.left; right: parent.right }
    height: view.topInset + view.gap + 2
    visible: view.settings.moduleStrip === "hover" && !view.keyboardAvailable
    HoverHandler { onHoveredChanged: view.stripEdgeHot = hovered }
  }
  Connections {
    target: view.settings
    function onModuleStripChanged() { view.stripEdgeHot = false; view.stripBodyHot = false }
  }

  // ---- layout ----------------------------------------------------------------
  Item {
    anchors {
      fill: parent
      topMargin: view.topInset + view.gap
      leftMargin: view.leftInset + view.gap * 2
      rightMargin: view.rightInset + view.gap * 2
      bottomMargin: view.bottomInset + view.gap * 2
    }

    ColumnLayout {
      id: deskLayout
      // The right stack has a fixed width, so its natural height is independent
      // of the space available to sessions. Give that space back to the left
      // column when fitting a tall stack, without feeding its wraps into width.
      property real stackHeight: 0
      Binding {
        // Read the measurement after Qt finishes laying out the children.
        target: deskLayout
        property: "stackHeight"
        delayed: true
        value: view.deskScale > 1 && rightColumn.visible ? rightColumn.implicitHeight : 0
      }
      readonly property real expansion: parent.height > 0
          ? Math.max(1, (stackHeight + (view.moduleStripShown ? 2 * Style.font.body : 0) + spacing) / parent.height) : 1
      width: parent.width * expansion
      anchors.horizontalCenter: parent.horizontalCenter
      height: Math.max(parent.height * expansion, implicitHeight)
      scale: height > 0 ? Math.min(1, parent.height / height) : 1
      transformOrigin: Item.Top
      // Same token as card-to-card and column-to-column. sm (4px at scale 1)
      // left the module strip a gap short of the rest of the desk (lg / view.gap, 8px).
      spacing: view.gap

      Item {
        id: stripHost
        Layout.fillWidth: true
        Layout.preferredHeight: view.moduleStripShown ? moduleStrip.implicitHeight : 0
        visible: view.moduleStripShown
        implicitHeight: moduleStrip.implicitHeight
        HoverHandler { onHoveredChanged: view.stripBodyHot = hovered }
        Flow {
          id: moduleStrip
          width: parent.width
          WorkButton { text: "WORK  /  " + view.sourceLabel + (view.staleReport ? "  STALE" : ""); tone: view.staleReport ? view.desk.red : view.desk.cyan; onChosen: view.workOpen = true }
          spacing: Style.spacing.sm
          Tag {
            text: view.desk.hardRefreshing ? "HARD REFRESH …" : "HARD REFRESH"
            tone: view.desk.hardRefreshing ? view.desk.yellow : view.desk.cyan
            MouseArea {
              anchors.fill: parent
              enabled: view.interactive && !view.desk.hardRefreshing
              cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
              onClicked: view.desk.hardRefresh()
            }
          }
          Repeater {
            model: view.moduleStripSections
            delegate: SectionChip { required property var modelData; section: modelData }
          }
          Tag {
            visible: view.projectFilter !== ""
            text: "PROJECT · " + view.projectFilter.replace(/^.*\//, "") + " ×"
            tone: view.desk.cyan
            MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.projectFilter = "" }
          }
          Tag { visible: !!view.settings.settingsError; text: view.settings.settingsError; tone: view.desk.red }
          // Discoverability, faint and in the strip: the two keys everyone needs.
          // On the wallpaper SUPER+D opens the desktop view; in that view it closes it.
          Tag {
            text: "SETTINGS"
            tone: view.settingsOpen ? view.desk.cyan : view.textFaint
            MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: view.settingsOpen = !view.settingsOpen }
          }
          // Cycles always → compact → overlay → hover → never. One chip, because
          // the row is already the thing a small desk is trying to get back.
          Tag {
            text: "STRIP · " + view.settings.moduleStrip.toUpperCase()
            tone: view.textFaint
            MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.cycleModuleStrip() }
          }
          Tag {
            text: !view.privacyMode ? "PRIVACY" : (view.settings.privacyUnlockCount > 0 ? "PRIVACY ON · " + view.settings.privacyUnlockCount + "/" + view.settings.privacyUnlockNeeded : "PRIVACY ON")
            tone: view.privacyMode ? view.desk.yellow : view.textFaint
            MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.togglePrivacyMode() }
          }
          Tag {
            text: view.settings.webEnabled ? (view.settings.webReady ? "WEB ON" : (view.settings.webStarting ? "WEB …" : "WEB FAILED")) : "WEB"
            tone: view.settings.webReady ? view.desk.green : (view.settings.webFailed ? view.desk.yellow : view.textFaint)
            // Off: open SETTINGS, where the setup gates live. On: turn WEB off.
            MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: { if (view.settings.webEnabled) view.settings.setWebEnabled(false); else view.settingsOpen = true } }
          }
          // The legend under the cards repeats these. compact drops them so the
          // enabled sections, SETTINGS and this chip fit on one line at 1280.
          Tag {
            visible: view.settings.moduleStrip !== "compact"
            text: view.ai.shortcutHint ? "SET UP SHORTCUTS · SEE README" : view.keyboardAvailable ? "SUPER+I HIDE DESK · SUPER+D / ESC CLOSE" : "SUPER+I HIDE DESK · SUPER+D SHOW OVER WINDOWS"
            tone: view.ai.shortcutHint ? view.desk.yellow : view.textFaint
          }
          // Keyboard shortcuts only reach the overlay (the wallpaper layer has no keyboard focus).
          Tag {
            visible: view.keyboardAvailable && view.settings.moduleStrip !== "compact"
            text: "1–9, 0 MODULES · J/K SESSION · ENTER FOCUS · A CLEAR"
            tone: view.textFaint
          }
          Tag {
            visible: view.desk.bunChecked && !view.desk.bunAvailable
            text: "⚠ " + view.desk.missingDependencyHint
            tone: view.desk.red
          }
        }
      }

      // App processes belong to systemd and survive either dashboard surface.
      Card {
        Layout.fillWidth: true
        sizeId: "apps"
        visible: view.sectionEnabled("apps")
        title: "APPS"
        hint: "Local development · fixed ports · shared across tasks"
        Apps {
          captionSize: view.deskFont.caption
          bodySize: view.deskFont.body
          privacyMode: view.privacyMode
          width: parent.width
          desk: view.desk
          interactive: view.interactive
          keyboardAvailable: view.keyboardAvailable
        }
      }

      RowLayout {
        Layout.fillWidth: true
        Layout.fillHeight: true
        spacing: view.gap

      // LEFT COLUMN: sessions + heatmap + recent
      ColumnLayout {
        id: leftColumn
        Layout.fillWidth: true
        Layout.fillHeight: true
        Layout.preferredWidth: 3
        Layout.maximumWidth: rightColumn.visible ? deskLayout.width - view.rightColumnWidth - view.gap : deskLayout.width
        spacing: view.gap

        // ---- live sessions ----
        Card {
          Layout.fillWidth: true
          sizeId: "sessions"
          visible: view.sectionEnabled("sessions")
          title: "LIVE AI SESSIONS" + (view.service.source ? "  /  " + view.sourceLabel : "")
          // Under a project filter `sessions` is a subset, so reporting its
          // length alone told the desk "1 running" while 24 were. A dashboard
          // that miscounts the machine because of its own view state is worse
          // than one that shows too much: report the real total, and name the
          // filter doing the hiding so the small × chip is not the only clue.
          hint: (view.projectFilter
                  ? view.sessions.length + " of " + view.allSessions.length + " running · filtered by " + view.projectFilter.replace(/^.*\//, "")
                  : view.sessions.length + " running")
                + (view.groupedSessionCount ? " · " + view.groupedSessionCount + " quiet grouped"
                    : view.quietSessionCount ? " · " + view.quietSessionCount + " quiet" : "")
                + (view.hiddenQuietCount ? " · " + view.hiddenQuietCount + " idle over "
                    + view.settings.sessionQuietMinutes + "m hidden" : "")
                + " · left focus · right inspect"
                + (view.settings.sessionSort === "terminal"
                    ? " · sorted: " + view.reachableSessionCount + " on a terminal, then " + view.workerSessionCount + " worker bees"
                    : "")
                + (view.groupableProviders.length ? " · ▴▾ next to an agent name groups it" : "")
                + (view.desk.error ? " · ⚠ " + view.desk.error : "")
          Flow {
            id: sessionFlow
            width: parent.width
            spacing: Style.spacing.md
            // One row: four wide cards, or up to six narrower ones. Wrapping to a
            // second row pushed RECENT TASKS off the bottom of a 1080p desk.
            //
            // Past a handful of agents that no longer holds: 25 sessions at six
            // columns is five rows of eight-line cards, which is the whole
            // screen and leaves no desk under it. ACTIVITY, RECENT TASKS and the
            // ops cards are the reason the desk exists, so the session cards are
            // the ones that give way. Dense mode narrows them and drops the
            // lines a glance does not need — the inspector still has all of it.
            readonly property bool dense: view.sortedSessions.length > 8
            // Columns are chosen to bound the number of ROWS, since rows are
            // what push the desk off the screen. Fewest columns that keep it to
            // about four, so the cards stay as wide as that allows.
            readonly property int targetColumns: dense
              ? Math.max(6, Math.min(8, Math.ceil(view.sortedSessions.length / 4)))
              : Math.max(4, Math.min(6, view.sortedSessions.length))
            // Measured, not guessed: this is multiplied by fontScale, and a
            // dense minimum of 138 came out at 184 on a 1.33 desk — wider than
            // the fitted width, so Flow fell back to six per row and the extra
            // columns bought nothing. 112 leaves eight columns reachable.
            readonly property int minimumCardWidth: Math.round((dense ? 112 : view.sortedSessions.length > 4 ? 150 : 210) * Style.fontScale)
            readonly property int fittedCardWidth: Math.floor((width - spacing * (targetColumns - 1)) / targetColumns)
            Repeater {
              model: view.sortedSessions
              delegate: Rectangle {
                id: sc
                required property var modelData
                required property int index
                readonly property color tone: view.desk.providerColor(modelData.provider)
                readonly property bool grouped: modelData.grouped === true
                readonly property var members: modelData.members || []
                // Deliberately short. A group listing its whole roster is taller
                // than every card beside it, and a Flow row is as tall as its
                // tallest card, so the list is a sample and the chip in the
                // module strip is how you see all of them. Non-dense neighbours
                // carry cwd, host, title and git lines, so a few more fit free
                // there. Hiding exactly one is never worth it — the "+ 1 more"
                // line occupies the same row as the member it replaced.
                readonly property int memberLimit: {
                  var cap = sessionFlow.dense ? 2 : 4
                  return sc.members.length === cap + 1 ? cap + 1 : cap
                }
                // Prefer collector.busy (Grok's title sticks on 🧠 after the turn).
                // Fall back to the title regex for snapshots from an older collector.
                // A group only ever holds quiet members, and it borrows the owner's
                // window, so it must not inherit that window's busy title.
                readonly property bool busy: !grouped && (modelData.busy === true || (modelData.busy !== false && modelData.window && /Processing|🧠|⚙|⏳|…/.test(String(modelData.window.title || ""))))
                property string previewSource: view.previewCache[String((sc.modelData.window || {}).address || "")] || ""
                // Fill four columns when they remain readable; narrower layouts
                // retain a minimum width and let Flow wrap naturally.
                width: Math.max(sessionFlow.minimumCardWidth, sessionFlow.fittedCardWidth); height: scol.implicitHeight + (sessionFlow.dense ? Style.spacing.sm : Style.spacing.lg) * 2
                clip: true
                // A daemon-hosted background session is real but unattended; dim it so it reads as secondary next to the interactive one.
                opacity: (sc.modelData.hosts || []).some(function(h) { return h && h.kind === "background" }) ? 0.72 : 1
                color: hover.containsMouse ? Util.alpha(tone, 0.16) : Util.alpha(tone, 0.08)
                border.color: view.keyboardSessionIndex === index ? tone : Util.alpha(tone, hover.containsMouse ? 0.9 : 0.45); border.width: view.keyboardSessionIndex === index ? 2 : 1; radius: view.radius
                readonly property bool canPreview: view.previewsEnabled && !view.privacyMode && !view.desk.remoteSource
                Image { anchors.fill: parent; visible: hover.containsMouse && sc.canPreview && sc.previewSource !== ""; source: sc.previewSource; fillMode: Image.PreserveAspectCrop; opacity: 0.28 }
                Timer { interval: 600; running: hover.containsMouse && sc.canPreview && sc.previewSource === "" && !!(sc.modelData.window && sc.modelData.window.address); onTriggered: if (!previewProc.running) previewProc.running = true }
                Process {
                  id: previewProc
                  command: ["bun", view.desk.previewPath, (sc.modelData.window || {}).address || ""]
                  stdout: StdioCollector { onStreamFinished: {
                    var source = view.acceptPreview(String((sc.modelData.window || {}).address || ""), text)
                    if (source) sc.previewSource = source
                  } }
                }
                ColumnLayout {
                  id: scol
                  anchors { fill: parent; margins: sessionFlow.dense ? Style.spacing.sm : Style.spacing.lg }
                  spacing: Style.spacing.xs
                  // The card's own focus/inspect MouseArea is declared after
                  // this column, which puts it on top of everything in here and
                  // made the controls inside unclickable. Text items do not
                  // accept mouse events, so lifting the whole column lets the
                  // provider name and the grouped rows take their own clicks
                  // while every other pixel still falls through to the card.
                  z: 1
                  RowLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    Rectangle { id: dot; width: 8; height: 8; radius: 4; color: sc.tone
                      opacity: sc.busy && sc.visible ? view.wave(1400, 1, 0.2) : 1 }
                    // The provider name plus a disclosure caret: grouping
                    // belongs to a provider, the provider is named here, and
                    // WHAT CHANGED already spells "this row expands and
                    // collapses" as a faint caption-sized ▴ / ▾. Same glyphs,
                    // same meaning — ▴ while the provider's cards are spread
                    // out (press to collapse them), ▾ once they are grouped
                    // (press to open them back up). A plain Item wrapper so
                    // one target covers name and caret without anchoring
                    // anything that the surrounding layout manages.
                    Item {
                      id: providerToggle
                      readonly property bool toggles: view.sessionGroupToggleable(sc.modelData.provider)
                      readonly property bool grouped: view.settings.sessionGroupEnabled(sc.modelData.provider)
                      implicitWidth: providerRow.implicitWidth
                      implicitHeight: providerRow.implicitHeight
                      Layout.alignment: Qt.AlignVCenter
                      Row {
                        id: providerRow
                        spacing: Style.spacing.xs
                        PlainText {
                          text: view.desk.providerLabel(sc.modelData.provider)
                          color: sc.tone
                          font.family: view.mono
                          font.bold: true
                          font.pixelSize: view.deskFont.body
                          font.underline: providerToggle.toggles && groupToggle.containsMouse
                        }
                        PlainText {
                          anchors.verticalCenter: parent.verticalCenter
                          visible: providerToggle.toggles
                          text: providerToggle.grouped ? "▾" : "▴"
                          // Faint like the one in WHAT CHANGED until the
                          // pointer arrives, so a glance still reads as cards.
                          color: groupToggle.containsMouse ? sc.tone : view.textFaint
                          font.family: view.mono
                          font.pixelSize: view.deskFont.caption
                        }
                      }
                      MouseArea {
                        id: groupToggle
                        // Slightly larger than the glyphs so the target is
                        // comfortable, without reaching the topic line below.
                        anchors { fill: parent; margins: -Style.spacing.xs }
                        hoverEnabled: true
                        enabled: view.interactive && providerToggle.toggles
                        acceptedButtons: Qt.LeftButton
                        cursorShape: Qt.PointingHandCursor
                        onClicked: function(mouse) {
                          view.settings.toggleSessionGroup(sc.modelData.provider)
                          mouse.accepted = true
                        }
                      }
                    }
                    // Which half of the "terminal" sort this card is in. Shown
                    // only in that mode, because in recency order the groups
                    // are interleaved and the chip would be noise on every
                    // card rather than a heading for a block of them.
                    Tag {
                      readonly property bool reachable: view.sessionReachable(sc.modelData)
                      visible: view.settings.sessionSort === "terminal" && !sc.grouped
                      text: reachable ? "TERMINAL" : "WORKER BEE"
                      tone: reachable ? view.desk.green : view.textFaint
                      Layout.minimumWidth: 0
                      Layout.preferredWidth: implicitWidth
                      Layout.maximumWidth: implicitWidth
                    }
                    // Unattended and idle for hours: probably a zombie. Right-click → inspector → STOP / END.
                    // Fill-and-cap: a non-fill Tag keeps its implicit width and paints into the next card.
                    Tag {
                      visible: sc.modelData.stale === true
                      text: "STALE · idle " + view.desk.dur((Date.now() - Number(sc.modelData.idleSince || Date.now())) / 1000)
                      tone: view.desk.yellow
                      Layout.fillWidth: true
                      Layout.minimumWidth: 0
                      Layout.preferredWidth: implicitWidth
                      Layout.maximumWidth: implicitWidth
                    }
                    Item { Layout.fillWidth: true; Layout.minimumWidth: 0 }
                    // A group's uptime is the host app's and every member shares
                    // it, so the slot is better spent saying how many of the
                    // grouped cards are still waiting to be looked at.
                    PlainText {
                      readonly property bool review: sc.grouped && sc.modelData.review > 0
                      text: review ? sc.modelData.review + " to review" : view.desk.dur(sc.modelData.uptimeSec)
                      color: review ? view.desk.yellow : view.textFaint
                      font.family: view.mono
                      font.bold: review
                      font.pixelSize: view.deskFont.caption
                    }
                  }
                  PlainText { Layout.fillWidth: true; Layout.minimumWidth: 0; text: sc.modelData.project || "/"; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.subtitle; elide: Text.ElideMiddle }
                  PlainText {
                    id: topicLine
                    readonly property string shown: view.displayTopic(sc.modelData.topic)
                    visible: !sc.grouped
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    text: topicLine.shown ? "↳ " + topicLine.shown
                      : "↳ " + (view.displayTitle((sc.modelData.window || {}).title) || view.sessionFactLine(sc.modelData) || "no prompts recorded yet")
                    color: topicLine.shown ? sc.tone : view.textDim
                    font.family: view.mono
                    font.pixelSize: view.deskFont.bodySmall
                    font.bold: !!topicLine.shown
                    wrapMode: Text.Wrap
                    maximumLineCount: sessionFlow.dense ? 1 : 2
                    elide: Text.ElideRight
                  }
                  // The grouped roster, one line each. This is the whole point of
                  // the group: nine bots cost nine lines instead of nine cards,
                  // and every one of them stays visible, nameable and clickable.
                  Repeater {
                    model: sc.grouped ? sc.members.slice(0, sc.memberLimit) : []
                    delegate: Rectangle {
                      id: memberRow
                      required property var modelData
                      Layout.fillWidth: true
                      Layout.minimumWidth: 0
                      implicitHeight: memberLabel.implicitHeight + Style.spacing.xs
                      radius: view.radius
                      color: memberHover.containsMouse ? Util.alpha(sc.tone, 0.18) : "transparent"
                      PlainText {
                        id: memberLabel
                        anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; leftMargin: Style.spacing.xs; rightMargin: Style.spacing.xs }
                        text: {
                          var at = view.sessionActivityAt(memberRow.modelData)
                          var label = memberRow.modelData.project || memberRow.modelData.name || "session"
                          return "· " + label + (at ? "  " + view.desk.dur((Date.now() - at) / 1000) : "")
                        }
                        color: view.textDim
                        font.family: view.mono
                        font.pixelSize: view.deskFont.caption
                        elide: Text.ElideRight
                      }
                      MouseArea {
                        id: memberHover
                        anchors.fill: parent
                        hoverEnabled: true
                        enabled: view.interactive
                        acceptedButtons: Qt.LeftButton | Qt.RightButton
                        cursorShape: Qt.PointingHandCursor
                        onClicked: function(mouse) {
                          // Right-click inspects this member specifically — the
                          // roster shares one pid, so the drawer is the only place
                          // an individual bot's detail is reachable once grouped.
                          if (mouse.button === Qt.RightButton) view.inspectedSession = memberRow.modelData
                          else if (view.desk.focusSession(memberRow.modelData)) view.navigated()
                          mouse.accepted = true
                        }
                      }
                    }
                  }
                  PlainText {
                    visible: sc.grouped && sc.members.length > sc.memberLimit
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    text: "+ " + (sc.members.length - sc.memberLimit) + " more"
                    color: view.textFaint
                    font.family: view.mono
                    font.pixelSize: view.deskFont.caption
                    elide: Text.ElideRight
                  }
                  PlainText { Layout.fillWidth: true; Layout.minimumWidth: 0; visible: !sessionFlow.dense && (!!sc.modelData.cwd); text: view.displayPath(sc.modelData.cwd || ""); color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideMiddle }
                  PlainText { Layout.fillWidth: true; Layout.minimumWidth: 0; visible: !sessionFlow.dense && ((sc.modelData.hosts || []).length > 0); text: "hosted in " + view.sessionHostLabel(sc.modelData) + view.jumpHint(sc.modelData); color: sc.tone; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
                  PlainText { Layout.fillWidth: true; Layout.minimumWidth: 0; visible: !sessionFlow.dense && (!!view.displayTopic(sc.modelData.topic) && !!(sc.modelData.window && sc.modelData.window.title)); text: view.displayTitle((sc.modelData.window || {}).title); color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
                  PlainText { Layout.fillWidth: true; Layout.minimumWidth: 0; visible: !sessionFlow.dense && (!!sc.modelData.git); text: sc.modelData.git ? ("git " + sc.modelData.git.branch + (sc.modelData.git.dirty ? " · " + sc.modelData.git.dirty + " changed" : " · clean") + (sc.modelData.git.ahead ? " · ↑" + sc.modelData.git.ahead : "") + (sc.modelData.git.behind ? " · ↓" + sc.modelData.git.behind : "") + (sc.modelData.git.conflicts ? " · " + sc.modelData.git.conflicts + " conflicts" : "")) : ""; color: sc.modelData.git && sc.modelData.git.conflicts ? view.desk.red : sc.modelData.git && sc.modelData.git.dirty ? view.desk.yellow : view.desk.green; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
                  PlainText { Layout.fillWidth: true; Layout.minimumWidth: 0; text: "pid " + sc.modelData.pid + (sc.modelData.name ? " · " + sc.modelData.name : "") + (sc.modelData.window ? " · ws " + sc.modelData.window.workspace : " · no window") + " · " + view.sessionResourceLine(sc.modelData.resources, false); color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
                }
                MouseArea {
                  id: hover; anchors.fill: parent; hoverEnabled: true; enabled: view.interactive
                  cursorShape: view.sessionReachable(sc.modelData) ? Qt.PointingHandCursor : Qt.ArrowCursor
                  acceptedButtons: Qt.LeftButton | Qt.RightButton
                  onClicked: function(mouse) {
                    if (mouse.button === Qt.RightButton) view.inspectedSession = sc.grouped ? (sc.modelData.owner || null) : sc.modelData
                    else if (view.desk.focusSession(sc.modelData)) view.navigated()
                  }
                }
              }
            }
            PlainText {
              visible: view.sortedSessions.length === 0
              // Parent is a Flow: Layout.* is ignored there, so size explicitly or wrapMode never wraps.
              width: sessionFlow.width
              wrapMode: Text.Wrap
              // "go start something" is a lie when a filter is what emptied the
              // list. Checked before the ready branch so the advice matches the
              // reason, and says how to get back.
              text: view.desk.bunChecked && !view.desk.bunAvailable ? view.desk.missingDependencyHint
                : view.projectFilter && view.allSessions.length > 0
                  ? "no sessions in " + view.projectFilter.replace(/^.*\//, "") + " — " + view.allSessions.length + " running elsewhere · clear the PROJECT chip above to see them"
                : view.hiddenQuietCount > 0
                  ? "nothing active — " + view.hiddenQuietCount + " session" + (view.hiddenQuietCount === 1 ? "" : "s") + " idle over " + view.settings.sessionQuietMinutes + "m, still running and hidden"
                : view.desk.ready ? "no agents running — go start something"
                : view.desk.error ? "collector error · " + view.desk.error
                : "collecting…"
              color: view.desk.bunChecked && !view.desk.bunAvailable ? view.desk.red : view.textFaint
              font.family: view.mono; font.pixelSize: view.deskFont.body
            }
          }
        }

        // ---- draggable operations intelligence ----
        GridLayout {
          visible: view.sectionEnabled("changes") || view.sectionEnabled("needs") || view.sectionEnabled("projects")
          Layout.fillWidth: true
          columns: Math.max(1, view.settings.enabledOpsCount())
          columnSpacing: view.gap
          Card {
            Layout.column: view.settings.opsVisibleIndex("changes")
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignTop
            visible: view.sectionEnabled("changes")
            moveId: "changes"
            moveGroup: "ops"
            dragAxis: "horizontal"
            draggable: true
            title: "WHAT CHANGED"
            hint: view.changeProjects.filter(function(item) { return view.changeUnseen(item) }).length + " unseen · click to inspect"
            glow: view.changeProjects.some(function(item) { return view.changeUnseen(item) })
            glowTone: view.desk.cyan
            ColumnLayout {
              width: parent.width
              spacing: Style.spacing.sm
              Repeater {
                model: {
                  var shown = view.changeProjects.slice(0, 3)
                  // Marking a row seen re-sorts it; keep the one being inspected on screen.
                  if (view.expandedChangeKey && !shown.some(function(item) { return view.projectKey(item) === view.expandedChangeKey })) {
                    var expanded = view.changeProjects.filter(function(item) { return view.projectKey(item) === view.expandedChangeKey })
                    if (expanded.length) shown = shown.slice(0, 2).concat(expanded)
                  }
                  return shown
                }
                delegate: Rectangle {
                  id: changeRow
                  required property var modelData
                  readonly property string key: view.projectKey(modelData)
                  readonly property var change: modelData.changes || ({})
                  readonly property bool unseen: view.changeUnseen(modelData)
                  readonly property bool expanded: view.expandedChangeKey === key
                  readonly property color tone: view.projectTone(modelData)
                  Layout.fillWidth: true
                  implicitHeight: changeColumn.implicitHeight + Style.spacing.sm * 2
                  radius: view.radius
                  color: Util.alpha(tone, unseen ? 0.13 : changeHover.hovered ? 0.09 : 0.035)
                  border.color: Util.alpha(tone, unseen ? 0.7 : 0.18)
                  border.width: 1
                  ColumnLayout {
                    id: changeColumn
                    anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: Style.spacing.sm }
                    spacing: Style.spacing.xs
                    RowLayout {
                      Layout.fillWidth: true
                      Rectangle { width: 7; height: 7; radius: 4; color: changeRow.unseen ? changeRow.tone : view.textFaint }
                      PlainText { text: changeRow.modelData.project || view.displayPath(changeRow.key); color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; font.bold: changeRow.unseen; Layout.preferredWidth: Math.round(120 * Style.fontScale); elide: Text.ElideMiddle }
                      PlainText { Layout.fillWidth: true; text: view.changeSummary(changeRow.modelData); color: changeRow.unseen ? changeRow.tone : view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
                      PlainText { text: changeRow.expanded ? "▴" : "▾"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                    }
                    Flow {
                      Layout.fillWidth: true
                      visible: changeRow.expanded
                      spacing: Style.spacing.xs
                      Repeater {
                        model: changeRow.change.files || []
                        delegate: Tag {
                          required property string modelData
                          text: modelData
                          tone: changeRow.tone
                          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.desk.copyText(parent.modelData) }
                        }
                      }
                      Tag { visible: !!changeRow.modelData.cwd; text: "OPEN PROJECT"; tone: view.desk.green; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.openProjectAndNavigate(changeRow.modelData.cwd) } }
                    }
                    PlainText { Layout.fillWidth: true; visible: changeRow.expanded && !!changeRow.change.commitSubject; text: (changeRow.change.headShort || "HEAD") + " · " + changeRow.change.commitSubject; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight }
                  }
                  HoverHandler { id: changeHover; enabled: view.interactive; cursorShape: Qt.PointingHandCursor }
                  TapHandler {
                    enabled: view.interactive
                    onTapped: {
                      view.settings.markChangeSeen(changeRow.key, changeRow.change.fingerprint)
                      view.expandedChangeKey = changeRow.expanded ? "" : changeRow.key
                    }
                  }
                }
              }
              PlainText { visible: view.changeProjects.length === 0; text: "no active repositories"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall }
            }
          }

          Card {
            Layout.column: view.settings.opsVisibleIndex("needs")
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignTop
            visible: view.sectionEnabled("needs")
            moveId: "needs"
            moveGroup: "ops"
            dragAxis: "horizontal"
            draggable: true
            title: "NEXT ACTIONS"
            hint: view.visibleAttention.length + " signals · " + view.visibleCollisions.length + " shared repos"
            glow: view.visibleAttention.length > 0
            glowTone: view.desk.yellow
            ColumnLayout {
              width: parent.width
              spacing: Style.spacing.sm
              Flow {
                Layout.fillWidth: true
                spacing: Style.spacing.xs
                Tag {
                  text: "ALERTS " + (view.settings.notificationsEnabled ? "ON" : "OFF")
                  tone: view.settings.notificationsEnabled ? view.desk.green : view.textFaint
                  MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.toggleNotificationsEnabled() }
                }
                Tag {
                  text: "QUIET " + (view.settings.quietStartHour < 10 ? "0" : "") + view.settings.quietStartHour + "–" + (view.settings.quietEndHour < 10 ? "0" : "") + view.settings.quietEndHour + " " + (view.settings.quietHoursEnabled ? "ON" : "OFF")
                  tone: view.settings.quietHoursEnabled ? view.desk.yellow : view.textFaint
                  MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.toggleQuietHoursEnabled() }
                }
                Repeater {
                  model: view.activeNotificationProviders
                  delegate: Tag {
                    required property string modelData
                    text: view.desk.providerLabel(modelData) + " " + (view.settings.notificationProviderEnabled(modelData) ? "●" : "○")
                    tone: view.settings.notificationProviderEnabled(modelData) ? view.desk.providerColor(modelData) : view.textFaint
                    MouseArea { anchors.fill: parent; enabled: view.interactive; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.toggleNotificationProvider(parent.modelData) }
                  }
                }
              }
              Repeater {
                model: view.visibleAttention.slice(0, 3)
                delegate: Rectangle {
                  id: attentionRow
                  required property var modelData
                  readonly property color tone: modelData.attention === "blocked" ? view.desk.red : modelData.attention === "waiting" ? view.desk.yellow : view.desk.green
                  Layout.fillWidth: true
                  implicitHeight: attentionColumn.implicitHeight + Style.spacing.sm * 2
                  radius: view.radius
                  color: Util.alpha(tone, 0.07)
                  border.color: Util.alpha(tone, 0.35)
                  border.width: 1
                  ColumnLayout {
                    id: attentionColumn
                    anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: Style.spacing.sm }
                    spacing: Style.spacing.xs
                    RowLayout {
                      Layout.fillWidth: true
                      Tag { text: attentionRow.modelData.attention === "blocked" ? "⚠ BLOCKED" : attentionRow.modelData.attention === "waiting" ? "? WAITING" : "✓ REVIEW"; tone: attentionRow.tone }
                      PlainText { Layout.fillWidth: true; text: attentionRow.modelData.project; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; font.bold: true; elide: Text.ElideMiddle }
                      PlainText { text: view.desk.ago(attentionRow.modelData.startedAt); color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                    }
                    PlainText { Layout.fillWidth: true; text: attentionRow.modelData.attentionReason || "session needs attention"; color: attentionRow.tone; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; elide: Text.ElideRight }
                    Flow {
                      Layout.fillWidth: true
                      spacing: Style.spacing.xs
                      Tag { text: view.attentionPrimaryLabel(attentionRow.modelData); tone: attentionRow.tone; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.activateAttention(attentionRow.modelData) } }
                      Tag { visible: !!attentionRow.modelData.attentionDetail; text: "COPY DETAIL"; tone: view.desk.cyan; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.desk.copyText(attentionRow.modelData.attentionDetail) } }
                      Tag { text: "10M"; tone: view.textDim; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.snoozeAttention(view.attentionKey(attentionRow.modelData)) } }
                      Tag { text: "×"; tone: view.textFaint; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.dismissAttention(view.attentionKey(attentionRow.modelData)) } }
                    }
                  }
                }
              }
              Flow {
                Layout.fillWidth: true
                visible: view.visibleCollisions.length > 0
                spacing: Style.spacing.xs
                Repeater {
                  model: view.visibleCollisions
                  delegate: Tag { required property var modelData; text: "⚠ SHARED · " + modelData.project + " · " + modelData.agents.length + " agents"; tone: view.desk.yellow }
                }
              }
              PlainText { visible: view.visibleAttention.length === 0 && view.visibleCollisions.length === 0; text: "nothing waiting — all sessions can continue"; color: view.desk.green; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall }
            }
          }

          Card {
            Layout.column: view.settings.opsVisibleIndex("projects")
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignTop
            visible: view.sectionEnabled("projects")
            moveId: "projects"
            moveGroup: "ops"
            dragAxis: "horizontal"
            draggable: true
            title: "PROJECT HEALTH"
            hint: view.projects.length + " repos · click to filter"
            glow: view.projects.some(function(item) { return item.status === "blocked" })
            glowTone: view.desk.red
            ColumnLayout {
              width: parent.width
              spacing: Style.spacing.sm
              Repeater {
                model: view.projects.slice(0, 4)
                delegate: Rectangle {
                  id: projectRow
                  required property var modelData
                  readonly property string key: view.projectKey(modelData)
                  readonly property color tone: view.projectTone(modelData)
                  readonly property var git: modelData.git || ({})
                  readonly property var change: modelData.changes || ({})
                  Layout.fillWidth: true
                  implicitHeight: projectColumn.implicitHeight + Style.spacing.sm * 2
                  radius: view.radius
                  color: Util.alpha(tone, projectHover.hovered || view.projectFilter === key ? 0.15 : 0.06)
                  border.color: Util.alpha(tone, view.projectFilter === key ? 0.85 : 0.35)
                  border.width: view.projectFilter === key ? 2 : 1
                  RowLayout {
                    id: projectColumn
                    anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: Style.spacing.sm }
                    spacing: Style.spacing.sm
                    Tag { text: view.projectStatusLabel(projectRow.modelData); tone: projectRow.tone }
                    PlainText { text: projectRow.modelData.project || view.displayPath(projectRow.key); color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; font.bold: true; elide: Text.ElideMiddle; Layout.maximumWidth: Math.round(120 * Style.fontScale) }
                    PlainText {
                      Layout.fillWidth: true
                      text: (projectRow.git.branch || "no branch") + (projectRow.git.dirty ? " · " + projectRow.git.dirty + " changed" : " · clean") + (projectRow.git.ahead ? " · ↑" + projectRow.git.ahead : "") + (projectRow.git.behind ? " · ↓" + projectRow.git.behind : "") + (projectRow.git.conflicts ? " · " + projectRow.git.conflicts + " conflicts" : "") + " · " + view.ciLabel(projectRow.modelData)
                      color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight
                    }
                    PlainText { text: (projectRow.modelData.agents || []).length + " AI"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                    Tag { visible: view.desk.canOpenProject(projectRow.modelData.cwd); text: "OPEN"; tone: view.desk.green; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.openProjectAndNavigate(projectRow.modelData.cwd) } }
                  }
                  HoverHandler { id: projectHover; enabled: view.interactive; cursorShape: Qt.PointingHandCursor }
                  TapHandler { enabled: view.interactive; onTapped: view.projectFilter = view.projectFilter === projectRow.key ? "" : projectRow.key }
                }
              }
              PlainText { visible: view.projects.length === 0; text: "no active repositories"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall }
            }
          }
        }

        // ---- heatmaps: AI prompts, GitHub and Gitea ----
        GridLayout {
          id: heatmapGrid
          Layout.fillWidth: true
          visible: view.sectionEnabled("activity") || view.sectionEnabled("github") || view.sectionEnabled("gitea")
          readonly property int enabledCount: Number(view.sectionEnabled("activity")) + Number(view.sectionEnabled("github")) + Number(view.sectionEnabled("gitea"))
          columns: Math.max(1, Math.min(enabledCount, Math.floor((width + columnSpacing) / (540 * Style.fontScale + columnSpacing))))
          columnSpacing: view.gap
          rowSpacing: view.gap
          Card {
            id: activityCard
            Layout.fillWidth: true
            // At medium widths keep the two forge cards beside each other.
            Layout.columnSpan: heatmapGrid.enabledCount === 3 && heatmapGrid.columns === 2 ? 2 : 1
            Layout.preferredWidth: 1
            Layout.minimumWidth: 0
            visible: view.sectionEnabled("activity")
            title: "ACTIVITY · LAST 7 DAYS"
            sizeId: "activity"
            hint: {
              var c = view.ai.counts || {}; var parts = []
              for (var k in c) parts.push(view.desk.providerLabel(k) + " " + c[k].today + "/" + c[k].week)
              return parts.length ? "today/week · " + parts.join(" · ") : ""
            }
            HeatPanel {
              cells: (view.ai.heatmap || {}).cells || []
              startTs: (view.ai.heatmap || {}).start || 0
              days: (view.ai.heatmap || {}).days || []
              kinds: ["claude", "kimi", "codex", "grok", "hermes", "opencode", "pi", "omp", "muse", "cursor", "gemini", "ollama"]
              unit: "prompts"
              kindFiltersCells: true
              selectedCell: view.activityCellFilter
              selectedKind: view.activityProviderFilter
              filterActive: view.activityFilterActive
              filterLabel: view.activityFilterLabel()
              onCellClicked: function(index) { view.toggleActivityCell(index) }
              onKindClicked: function(kind) { view.toggleActivityProvider(kind) }
              onClearClicked: view.clearActivityFilter()
            }
          }
          Card {
            id: githubCard
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.minimumWidth: 0
            visible: view.sectionEnabled("github")
            title: "GITHUB · LAST 7 DAYS"
            sizeId: "github"
            hint: view.githubHint()
            HeatPanel {
              cells: view.github.cells || []
              startTs: (view.github.days || [])[0] || 0
              days: view.github.days || []
              kinds: view.githubKinds
              colorFor: function(kind) { return view.githubKindColor(kind) }
              labelFor: function(kind) { return view.githubKindLabel(kind) }
              unit: "events"
              showRepos: true
              kindFiltersCells: true
              selectedCell: view.githubCellFilter
              selectedKind: view.githubKindFilter
              filterActive: view.githubFilterActive
              filterLabel: view.githubFilterLabel()
              idleStatus: view.githubStatus()
              hoverStatus: "click to pin"
              pinnedBreakdown: true
              emptyText: view.github.state === "ok" ? "no GitHub activity in the last 7 days" : view.githubStatus()
              onCellClicked: function(index) { view.toggleGithubCell(index) }
              onKindClicked: function(kind) { view.toggleGithubKind(kind) }
              onClearClicked: { view.githubCellFilter = -1; view.githubKindFilter = "" }
            }
          }
          Card {
            id: giteaCard
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.minimumWidth: 0
            visible: view.sectionEnabled("gitea")
            title: "GITEA · LAST 7 DAYS"
            sizeId: "gitea"
            hint: view.giteaHint()
            HeatPanel {
              cells: view.gitea.cells || []
              startTs: (view.gitea.days || [])[0] || 0
              days: view.gitea.days || []
              kinds: view.giteaKinds
              colorFor: function(kind) { return view.giteaKindColor(kind) }
              labelFor: function(kind) { return view.giteaKindLabel(kind) }
              unit: "events"
              showRepos: true
              kindFiltersCells: true
              selectedCell: view.giteaCellFilter
              selectedKind: view.giteaKindFilter
              filterActive: view.giteaFilterActive
              filterLabel: view.giteaFilterLabel()
              idleStatus: view.giteaStatus()
              hoverStatus: "click to pin"
              pinnedBreakdown: true
              emptyText: view.gitea.state === "ok" ? "no Gitea activity in the last 7 days" : view.giteaStatus()
              onCellClicked: function(index) { view.toggleGiteaCell(index) }
              onKindClicked: function(kind) { view.toggleGiteaKind(kind) }
              onClearClicked: { view.giteaCellFilter = -1; view.giteaKindFilter = "" }
            }
          }
        }

        // ---- recent prompts / task history ----
        Card {
          Layout.fillWidth: true
          Layout.fillHeight: true
          Layout.minimumHeight: Math.round(150 * Style.fontScale)
          sizeId: "recent"
          visible: view.sectionEnabled("recent")
          title: "RECENT TASKS · WHAT GOT ASKED"
          hint: view.promptSearch ? (view.visibleRecentTasks.length + " matches") : view.activityFilterActive ? ("filtered · " + view.visibleRecentTasks.length + " shown") : "80 loaded · wheel anywhere · drag scrollbar"
          clip: true
          Rectangle {
            id: promptSearchBox
            width: parent.width
            height: Math.round(28 * Style.fontScale)
            radius: view.radius
            color: Util.alpha(view.desk.themeForeground, promptSearchInput.activeFocus ? 0.10 : 0.045)
            border.color: Util.alpha(promptSearchInput.activeFocus ? view.desk.cyan : view.desk.themeForeground, promptSearchInput.activeFocus ? 0.65 : 0.14)
            border.width: 1
            PlainText { anchors { left: parent.left; leftMargin: Style.spacing.md; verticalCenter: parent.verticalCenter } text: "⌕"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.body }
            TextInput {
              id: promptSearchInput
              anchors { left: parent.left; leftMargin: Style.spacing.xl * 2; right: clearSearch.left; rightMargin: Style.spacing.sm; verticalCenter: parent.verticalCenter }
              text: view.promptSearch
              color: view.desk.themeForeground
              selectionColor: Util.alpha(view.desk.cyan, 0.45)
              font.family: view.mono
              font.pixelSize: view.deskFont.bodySmall
              clip: true
              enabled: view.keyboardAvailable
              onTextChanged: view.promptSearch = text
              PlainText { visible: !parent.text && !parent.activeFocus; text: view.keyboardAvailable ? "search prompt, project, or provider…" : view.ai.shortcutHint ? "search in the overlay" : "search in the overlay · SUPER+D"; color: view.textFaint; font: parent.font }
            }
            PlainText {
              id: clearSearch
              anchors { right: parent.right; rightMargin: Style.spacing.md; verticalCenter: parent.verticalCenter }
              visible: view.promptSearch !== ""
              text: "×"
              color: view.textDim
              font.family: view.mono; font.pixelSize: view.deskFont.body
              MouseArea { anchors.fill: parent; anchors.margins: -Style.spacing.sm; cursorShape: Qt.PointingHandCursor; onClicked: { promptSearchInput.text = ""; promptSearchInput.forceActiveFocus() } }
            }
          }
          ListView {
            id: recentList
            function applyWheel(wheel) {
              var pixelY = wheel.pixelDelta ? Number(wheel.pixelDelta.y || 0) : 0
              var angleY = wheel.angleDelta ? Number(wheel.angleDelta.y || 0) : 0
              // Touchpads report tiny pixel deltas; mouse wheels report 120
              // units per notch. Give both enough travel to feel immediate.
              var delta = pixelY !== 0 ? pixelY * 2.75 : (angleY / 120) * Math.round(120 * Style.fontScale)
              if (!isFinite(delta) || delta === 0) { wheel.accepted = false; return }
              contentY = Math.max(0, Math.min(Math.max(0, contentHeight - height), contentY - delta))
              wheel.accepted = true
            }
            y: promptSearchBox.height + Style.spacing.sm
            width: parent.width - Math.round(14 * Style.fontScale)
            height: Math.max(0, (parent.height > 0 ? parent.height : 300) - y)
            model: view.visibleRecentTasks
            spacing: Style.spacing.xs
            clip: true
            interactive: view.interactive
            boundsBehavior: Flickable.StopAtBounds
            flickableDirection: Flickable.VerticalFlick
            maximumFlickVelocity: Math.round(6000 * Style.fontScale)
            flickDeceleration: Math.round(1500 * Style.fontScale)
            WheelHandler {
              enabled: view.interactive
              target: null
              onWheel: function(event) { recentList.applyWheel(event) }
            }
            delegate: Rectangle {
              id: ri
              required property var modelData
              readonly property bool live: modelData.live === true
              readonly property bool navigable: live && !!(modelData.window && modelData.window.address)
              readonly property bool resumable: !live && view.desk.canResume(modelData.provider, modelData.session)
              readonly property bool pinned: view.settings.promptPinned(view.promptKey(modelData))
              readonly property color tone: view.desk.providerColor(modelData.provider)
              width: recentList.width
              height: rrow.implicitHeight + Style.spacing.sm
              radius: view.radius
              color: (live || resumable) ? Util.alpha(tone, recentHover.hovered ? 0.16 : (live ? 0.07 : 0.025)) : "transparent"
              border.color: (live || (resumable && recentHover.hovered)) ? Util.alpha(tone, recentHover.hovered ? 0.65 : 0.22) : "transparent"
              border.width: live || (resumable && recentHover.hovered) ? 1 : 0
              opacity: live ? 1.0 : (resumable ? 0.62 : 0.40)
              RowLayout {
                id: rrow
                anchors {
                  left: parent.left
                  right: parent.right
                  verticalCenter: parent.verticalCenter
                  leftMargin: Style.spacing.sm
                  rightMargin: Style.spacing.sm
                }
                spacing: Style.spacing.md
                PlainText { text: (ri.pinned ? "★" : "") + view.desk.ago(ri.modelData.ts); color: ri.pinned ? ri.tone : view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; Layout.preferredWidth: Math.round(28 * Style.fontScale); horizontalAlignment: Text.AlignRight }
                Tag { text: view.desk.providerLabel(ri.modelData.provider); tone: view.desk.providerColor(ri.modelData.provider) }
                PlainText { text: view.displayPath(ri.modelData.project || "").replace(/^.*\//, ""); color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; Layout.preferredWidth: Math.round(110 * Style.fontScale); elide: Text.ElideLeft }
                PlainText { Layout.fillWidth: true; text: view.displayPrompt(ri.modelData.text); color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; elide: Text.ElideRight; maximumLineCount: 1 }
                PlainText {
                  visible: recentHover.hovered && (ri.navigable || ri.resumable)
                  text: ri.navigable ? "FOCUS" : "RESUME"
                  color: ri.tone
                  font.family: view.mono
                  font.pixelSize: view.deskFont.caption
                  font.bold: true
                }
              }
              HoverHandler {
                id: recentHover
                enabled: view.interactive
                cursorShape: (ri.navigable || ri.resumable) ? Qt.PointingHandCursor : Qt.ArrowCursor
              }
              TapHandler {
                enabled: view.interactive
                acceptedButtons: Qt.LeftButton
                onTapped: {
                  if (ri.navigable) view.navigateTo(ri.modelData.window.address)
                  else if (ri.resumable && view.desk.resumeSession(ri.modelData.provider, ri.modelData.session, ri.modelData.project)) view.navigated()
                }
              }
              TapHandler {
                enabled: view.interactive
                acceptedButtons: Qt.RightButton
                onTapped: view.selectedPrompt = ri.modelData
              }
            }
          }
          Rectangle {
            id: recentScrollTrack
            visible: recentList.contentHeight > recentList.height && recentList.height > 0
            width: Math.max(12, Math.round(14 * Style.fontScale))
            radius: width / 2
            color: scrollTrackMouse.containsMouse ? Util.alpha(view.desk.themeForeground, 0.09) : "transparent"
            x: parent.width - width
            y: recentList.y
            height: recentList.height
            function seek(pointerY) {
              var usable = Math.max(1, height - recentScrollThumb.height)
              var ratio = Math.max(0, Math.min(1, (pointerY - recentScrollThumb.height / 2) / usable))
              recentList.contentY = ratio * Math.max(0, recentList.contentHeight - recentList.height)
            }
            Rectangle {
              id: recentScrollThumb
              width: Math.max(6, Math.round(8 * Style.fontScale))
              x: (parent.width - width) / 2
              radius: width / 2
              color: scrollTrackMouse.pressed ? view.desk.cyan : Util.alpha(view.desk.cyan, scrollTrackMouse.containsMouse ? 0.78 : 0.55)
              y: Math.max(0, Math.min(parent.height - height, (recentList.contentY / Math.max(1, recentList.contentHeight - recentList.height)) * Math.max(0, parent.height - height)))
              height: Math.max(Math.round(24 * Style.fontScale), parent.height * parent.height / Math.max(parent.height, recentList.contentHeight))
            }
            MouseArea {
              id: scrollTrackMouse
              anchors.fill: parent
              enabled: view.interactive
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onWheel: function(wheel) { recentList.applyWheel(wheel) }
              onPressed: function(mouse) { recentScrollTrack.seek(mouse.y) }
              onPositionChanged: function(mouse) { if (pressed) recentScrollTrack.seek(mouse.y) }
            }
          }
          PlainText {
            anchors.centerIn: parent
            visible: view.activityFilterActive && view.visibleRecentTasks.length === 0
            text: "no prompts in this filter"
            color: view.textFaint
            font.family: view.mono
            font.pixelSize: view.deskFont.bodySmall
          }
        }
      }

      // RIGHT COLUMN: usage + local AI + remote roster + machine corner
      GridLayout {
        id: rightColumn
        visible: view.sectionEnabled("usage") || view.sectionEnabled("localAi") || view.sectionEnabled("machine") || view.sectionEnabled("media") || view.sectionEnabled("containers") || (view.sectionEnabled("fleet") && view.fleet.length > 0) || (view.sectionEnabled("hermesHosts") && view.hermesHosts.length > 0) || !!view.ai.remoteRoster
        Layout.fillHeight: true
        // A fixed column: content-driven widths let the column drift narrower
        // whenever card text became shrinkable, and rows then overran the border.
        Layout.preferredWidth: view.rightColumnWidth
        Layout.maximumWidth: view.rightColumnWidth
        Layout.minimumWidth: view.rightColumnWidth
        columns: 1
        rowSpacing: view.gap
        columnSpacing: 0

        // ---- subscription usage (from omarchy.agents cache when present) ----
        Card {
          Layout.row: view.settings.rightIndex("usage")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("usage")
          moveId: "usage"
          draggable: true
          title: "USAGE & LIMITS"
          hint: {
            var keys = Object.keys(view.usage); return keys.length ? "omarchy agents · grok/opencode local · | = even pace · +n ahead, -n behind" : "enable the Agents bar widget"
          }
          ColumnLayout {
            width: parent.width
            spacing: Style.spacing.md
            Flow {
              Layout.fillWidth: true
              spacing: Style.spacing.xs
              Repeater {
                model: {
                  var _g = view.desk.dataGeneration
                  return Object.keys(view.usage).filter(function(k) { return view.usage[k] && view.usage[k].ready !== false })
                }
                delegate: Tag {
                  required property string modelData
                  text: view.desk.providerLabel(modelData)
                  tone: view.desk.providerColor(modelData)
                  opacity: !view.usageProviderFilter || view.usageProviderFilter === modelData ? 1 : 0.35
                  MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.usageProviderFilter = view.usageProviderFilter === parent.modelData ? "" : parent.modelData }
                }
              }
              Tag { text: view.usageMetric === "value" ? "≈ $ VALUE" : "TOKENS"; tone: view.usageMetric === "value" ? view.desk.green : view.desk.cyan; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.usageMetric = view.usageMetric === "value" ? "tokens" : "value" } }
              Tag { text: view.usageForecastMode ? "FORECAST" : "PERCENT"; tone: view.desk.cyan; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.usageForecastMode = !view.usageForecastMode } }
            }
            // ---- 7-day trend: one line per provider, tokens or estimated value ----
            Item {
              id: usageTrend
              Layout.fillWidth: true
              visible: view.usageSeries.length > 0
              implicitHeight: trendCanvas.height + trendReadout.implicitHeight + Style.spacing.xs
              property int hovered: -1
              readonly property var days: view.ai.usageDays || []
              readonly property int labelWidth: Math.round(38 * Style.fontScale)
              function fmt(n) { return view.usageMetric === "value" ? view.usageMoney(n) : view.desk.tokens(n) }
              function dayLabel(index) {
                var key = String(days[index] || ""); if (!key) return ""
                var parts = key.split("-"); return parts.length === 3 ? parts[1] + "-" + parts[2] : key
              }
              Canvas {
                id: trendCanvas
                width: parent.width
                height: Math.round(62 * Style.fontScale)
                readonly property var series: view.usageSeries
                onSeriesChanged: requestPaint()
                Connections { target: view; function onDeskFontChanged() { trendCanvas.requestPaint() } function onTextDimChanged() { trendCanvas.requestPaint() } }
                onWidthChanged: requestPaint()
                Connections { target: usageTrend; function onHoveredChanged() { trendCanvas.requestPaint() } }
                Connections { target: view.desk; function onThemeForegroundChanged() { trendCanvas.requestPaint() } function onGreenChanged() { trendCanvas.requestPaint() } }
                onPaint: {
                  var ctx = getContext("2d"); ctx.reset()
                  // top padding keeps the topmost gridline label inside the canvas
                  var left = usageTrend.labelWidth, top = Math.round(7 * Style.fontScale), bottom = height - 4, plot = width - left - 2
                  var list = series, n = list.length ? list[0].points.length : 0
                  if (!n) return
                  var max = 1
                  for (var s = 0; s < list.length; s++) for (var i = 0; i < n; i++) max = Math.max(max, Number(list[s].points[i]) || 0)
                  ctx.font = view.deskFont.caption + "px \"" + view.mono + "\""
                  ctx.textBaseline = "middle"
                  ctx.lineWidth = 1
                  var grid = Qt.rgba(view.textFaint.r, view.textFaint.g, view.textFaint.b, 0.35)
                  for (var t = 0; t < 3; t++) {
                    var y = top + (bottom - top) * t / 2
                    ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(width, y); ctx.stroke()
                    ctx.fillStyle = Qt.rgba(view.textFaint.r, view.textFaint.g, view.textFaint.b, 1)
                    ctx.textAlign = "left"; ctx.fillText(usageTrend.fmt(max * (1 - t / 2)), 0, y)
                  }
                  for (var k = 0; k < list.length; k++) {
                    var tone = view.desk.providerColor(list[k].provider)
                    ctx.beginPath()
                    for (var p = 0; p < n; p++) {
                      var x = left + (n === 1 ? plot / 2 : p * plot / (n - 1))
                      var yy = bottom - (Number(list[k].points[p]) || 0) / max * (bottom - top)
                      if (p === 0) ctx.moveTo(x, yy); else ctx.lineTo(x, yy)
                    }
                    ctx.strokeStyle = tone; ctx.lineWidth = 2; ctx.stroke()
                    if (list.length <= 3 && n > 1) { ctx.lineTo(left + plot, bottom); ctx.lineTo(left, bottom); ctx.closePath(); ctx.fillStyle = Qt.rgba(tone.r, tone.g, tone.b, 0.08); ctx.fill() }
                  }
                  if (usageTrend.hovered >= 0 && usageTrend.hovered < n) {
                    var hx = left + (n === 1 ? plot / 2 : usageTrend.hovered * plot / (n - 1))
                    ctx.strokeStyle = Qt.rgba(view.desk.themeForeground.r, view.desk.themeForeground.g, view.desk.themeForeground.b, 0.35)
                    ctx.beginPath(); ctx.moveTo(hx, top); ctx.lineTo(hx, bottom); ctx.stroke()
                    for (var q = 0; q < list.length; q++) {
                      var py = bottom - (Number(list[q].points[usageTrend.hovered]) || 0) / max * (bottom - top)
                      ctx.beginPath(); ctx.arc(hx, py, 3, 0, 2 * Math.PI); ctx.fillStyle = view.desk.providerColor(list[q].provider); ctx.fill()
                    }
                  }
                }
                MouseArea {
                  anchors.fill: parent; hoverEnabled: true; enabled: view.interactive
                  onPositionChanged: function(mouse) {
                    var n = trendCanvas.series.length ? trendCanvas.series[0].points.length : 0
                    if (n < 2) { usageTrend.hovered = n ? 0 : -1; return }
                    var plot = trendCanvas.width - usageTrend.labelWidth - 2
                    usageTrend.hovered = Math.max(0, Math.min(n - 1, Math.round((mouse.x - usageTrend.labelWidth) / plot * (n - 1))))
                  }
                  onExited: usageTrend.hovered = -1
                }
              }
              PlainText {
                id: trendReadout
                anchors { top: trendCanvas.bottom; topMargin: Style.spacing.xs; left: parent.left; right: parent.right }
                elide: Text.ElideRight
                font.family: view.mono; font.pixelSize: view.deskFont.caption
                color: usageTrend.hovered >= 0 ? view.desk.themeForeground : view.textFaint
                text: {
                  var list = view.usageSeries, n = list.length ? list[0].points.length : 0
                  if (!n) return ""
                  if (usageTrend.hovered < 0) {
                    var parts = []
                    for (var i = 0; i < list.length; i++) {
                      var sum = 0; for (var d = 0; d < n; d++) sum += Number(list[i].points[d]) || 0
                      parts.push(view.desk.providerLabel(list[i].provider) + " " + usageTrend.fmt(sum))
                    }
                    return usageTrend.dayLabel(0) + " → " + usageTrend.dayLabel(n - 1) + " · 7d " + parts.join(" · ") + (view.usageMetric === "value" ? " est." : "")
                  }
                  var at = []
                  for (var j = 0; j < list.length; j++) at.push(view.desk.providerLabel(list[j].provider) + " " + usageTrend.fmt(list[j].points[usageTrend.hovered]))
                  return usageTrend.dayLabel(usageTrend.hovered) + " · " + at.join(" · ")
                }
              }
            }
            Repeater {
              model: {
                var _g = view.desk.dataGeneration
                return Object.keys(view.usage).filter(function(k) { return view.usage[k] && view.usage[k].ready !== false && (!view.usageProviderFilter || view.usageProviderFilter === k) })
              }
              delegate: Rectangle {
                id: up
                required property string modelData
                readonly property var u: view.usage[modelData] || ({})
                readonly property color tone: view.desk.providerColor(modelData)
                Layout.fillWidth: true
                implicitHeight: upColumn.implicitHeight + Style.spacing.sm * 2
                radius: view.radius
                color: Util.alpha(up.tone, 0.07)
                border.color: Util.alpha(up.tone, 0.28)
                border.width: 1
                ColumnLayout {
                  id: upColumn
                  anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: Style.spacing.sm }
                  spacing: Style.spacing.xs
                  RowLayout {
                    Layout.fillWidth: true
                    PlainText { text: up.u.name || up.modelData; color: up.tone; font.family: view.mono; font.bold: true; font.pixelSize: view.deskFont.body }
                    PlainText { text: up.u.tierLabel || ""; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                    Item { Layout.fillWidth: true }
                    PlainText { text: "today " + (up.u.todayPrompts || 0) + "p" + (up.u.todaySessions ? " · " + up.u.todaySessions + " sess" : "") + (up.u.hasTokenData ? " · " + view.desk.tokens(up.u.todayTotalTokens) + " tok" + (up.u.value && up.u.value.today !== null && up.u.value.today !== undefined ? " · ≈" + view.usageMoney(up.u.value.today) : "") : ""); color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                  }
                  PlainText {
                    Layout.fillWidth: true
                    visible: !!up.u.authHelpText
                    text: up.u.authHelpText || ""
                    color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption
                    elide: Text.ElideRight
                  }
                  PlainText {
                    Layout.fillWidth: true
                    // A provider with no lifetime tokens has nothing to say here.
                    visible: !!(up.u.value && up.u.value.totals) && (Number((up.u.value.totals || {}).inputTokens || 0) + Number((up.u.value.totals || {}).outputTokens || 0) + Number((up.u.value.totals || {}).cacheReadInputTokens || 0) + Number((up.u.value.totals || {}).cacheCreationInputTokens || 0)) > 0
                    elide: Text.ElideRight
                    text: {
                      var v = up.u.value || {}, t = v.totals || {}
                      var all = Number(t.inputTokens || 0) + Number(t.outputTokens || 0) + Number(t.cacheReadInputTokens || 0) + Number(t.cacheCreationInputTokens || 0)
                      var parts = ["lifetime " + view.desk.tokens(all) + " tok"]
                      if (all > 0) parts.push(Math.round(100 * Number(t.cacheReadInputTokens || 0) / all) + "% cache reads")
                      if (v.lifetime !== null && v.lifetime !== undefined) parts.push("≈" + view.usageMoney(v.lifetime) + (v.pricedShare < 0.999 ? " (" + Math.round(v.pricedShare * 100) + "% priced)" : "") + " est.")
                      else if (all > 0) parts.push("unpriced")
                      if (up.u.totalSessions) parts.push(up.u.totalSessions + " sessions")
                      return parts.join(" · ")
                    }
                    color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption
                  }
                  // Per-model breakdown. Anthropic gives Fable its own rate-limit
                  // window above; OpenAI and xAI publish no per-model window, so
                  // this is each model's share of the work instead. Driven purely
                  // by what the provider reports — a model released tomorrow
                  // appears here on its own, with no change to this file.
                  Repeater {
                    model: (up.u.models || []).filter(function(m) { return m && ((m.share || 0) > 0 || (m.sessions || 0) > 0) })
                    delegate: Meter {
                      required property var modelData
                      Layout.fillWidth: true
                      label: modelData.id || ""
                      value: up.u.hasTokenData
                        ? view.desk.tokens(modelData.todayTokens) + " tok  ·  " + Math.round((modelData.share || 0) * 100) + "%"
                        : (modelData.sessions || 0) + " sess"
                      // A provider with no token counts has no share to draw.
                      fraction: up.u.hasTokenData ? (modelData.share || 0) : 0
                      tone: up.tone
                    }
                  }
                  // Why a provider has no limit bars. Absent everywhere else, so it
                  // costs a row only for the provider that needs to explain itself.
                  PlainText {
                    Layout.fillWidth: true
                    visible: !!up.u.usageStatusText && !(up.u.limits || []).length
                    text: up.u.usageStatusText || ""
                    color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption
                    elide: Text.ElideRight
                  }
                  Repeater {
                    model: up.u.limits || []
                    delegate: Meter {
                      required property var modelData
                      readonly property var projection: view.usageProjection(modelData)
                      Layout.fillWidth: true
                      label: view.usageLimitLabel(modelData)
                      value: (view.usageForecastMode ? (projection === null ? "learning" : "→ " + Math.round(projection * 100) + "% at reset") : "") + (modelData.resetsAt ? (view.usageForecastMode ? "  " : "") + "↻ " + view.desk.until(Date.parse(modelData.resetsAt)) : "")
                      fraction: modelData.percent || 0
                      pace: view.usagePace(modelData)
                      tone: (modelData.percent || 0) > 0.85 ? view.desk.red : (modelData.percent || 0) > 0.6 ? view.desk.yellow : up.tone
                    }
                  }
                }
              }
            }
            PlainText { visible: Object.keys(view.usage).length === 0; text: "no usage cache yet"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall }
          }
        }

        // ---- local AI ----
        Card {
          id: localAiCard
          Layout.row: view.settings.rightIndex("localAi")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("localAi")
          moveId: "localAi"
          draggable: true
          title: "LOCAL AI"
          readonly property var ol: (view.ai.providers || {}).ollama || ({})
          readonly property var servers: view.ai.modelServers || []
          readonly property var availableModels: ol && Array.isArray(ol.models) ? ol.models : []
          readonly property var selectedModel: modelObject(view.settings.selectedOllamaModel)
          property string pendingLargeModel: ""
          property string loadNotice: ""
          // One width for every action tag (LOAD / LOADED / CONFIRM / WORKING / UNLOAD)
          // so the column lines up; arrows are a compact fixed pair beside it.
          readonly property int actionWidth: Math.round(66 * Style.fontScale)
          readonly property int arrowWidth: Math.round(20 * Style.fontScale)
          // Meta text keeps its natural width up to this cap; the fixed arrow and
          // action slots after it are what line the rows up.
          readonly property int metaWidth: Math.round(130 * Style.fontScale)

          function modelName(item) { return String((item && typeof item === "object") ? (item.name || "") : (item || "")) }
          function modelList() { return Array.isArray(availableModels) ? availableModels : [] }
          function modelObject(name) {
            var wanted = String(name || ""), models = modelList()
            for (var i = 0; i < models.length; i++) {
              var item = models[i], itemName = modelName(item)
              if (itemName === wanted) return (item && typeof item === "object") ? item : ({ name: itemName, size: 0 })
            }
            if (models.length) {
              var first = models[0]
              return (first && typeof first === "object") ? first : ({ name: modelName(first), size: 0 })
            }
            return ({ name: "", size: 0 })
          }
          function modelIndex(name) {
            var models = modelList()
            for (var i = 0; i < models.length; i++) if (modelName(models[i]) === String(name || "")) return i
            return -1
          }
          function ensureSelection() {
            if (!view.settings.ready || view.desk.demoMode) return
            var models = modelList()
            if (models.length && modelIndex(view.settings.selectedOllamaModel) < 0)
              view.settings.setSelectedOllamaModel(modelName(models[0]))
          }
          function stepModel(delta) {
            var models = modelList()
            if (!models.length) return
            var index = modelIndex(view.settings.selectedOllamaModel)
            if (index < 0) index = 0
            index = (index + Number(delta) + models.length) % models.length
            view.settings.setSelectedOllamaModel(modelName(models[index]))
            pendingLargeModel = ""
            loadNotice = ""
          }
          function modelLoaded(name) {
            var loaded = ol.loaded || []
            for (var i = 0; i < loaded.length; i++) if (String(loaded[i].name || "") === String(name || "")) return true
            return false
          }
          function needsConfirmation(model) {
            var size = Number((model || {}).size || 0)
            if (!size) return false
            var gpu = view.machine.gpu || null
            var gpuPresent = !!(gpu && Number(gpu.memTotal || 0) > 0)
            var gpuFree = gpuPresent ? Math.max(0, Number(gpu.memTotal || 0) - Number(gpu.memUsed || 0)) : 0
            var mem = view.machine.mem || {}, ramFree = Math.max(0, Number(mem.total || 0) - Number(mem.used || 0))
            // A full GPU is still a GPU: confirm when the model will not fit in what is free.
            if (size >= 8 * 1024 * 1024 * 1024) return true
            if (gpuPresent) return size > gpuFree
            return ramFree > 0 && size > ramFree * 0.65
          }
          function requestLoad() {
            var name = String(selectedModel.name || "")
            if (!name || view.desk.ollamaBusy || modelLoaded(name)) return
            if (needsConfirmation(selectedModel) && pendingLargeModel !== name) {
              pendingLargeModel = name
              loadNotice = "large model · press confirm to pin in memory"
              return
            }
            pendingLargeModel = ""
            loadNotice = ""
            view.desk.controlOllama("load", name)
          }
          function requestUnload(name) {
            if (view.desk.ollamaBusy) return
            pendingLargeModel = ""
            loadNotice = ""
            view.desk.controlOllama("unload", name)
          }
          onOlChanged: ensureSelection()
          Component.onCompleted: ensureSelection()
          hint: ol.up ? "ollama up · " + (ol.modelCount || 0) + " models" + (!view.privacyMode && view.settings.ollamaHost ? " · " + String(view.settings.ollamaHost).replace(/^https?:\/\//, "") : "") : servers.length ? "model servers" : "ollama down"
          ColumnLayout {
            id: localAiColumn
            // Anchors, not a width binding: the rows must be handed exactly the
            // card's inner width so their fill items shrink instead of overflowing.
            anchors { left: parent.left; right: parent.right }
            spacing: Style.spacing.sm
            ListView {
              id: serverList
              Layout.fillWidth: true
              readonly property int rowHeight: serverFont.height * 2 + Style.spacing.xs
              Layout.preferredHeight: Math.min(2, count) * rowHeight
              visible: count > 0
              clip: true
              model: localAiCard.servers
              TextMetrics { id: serverFont; text: "Ag"; font.family: view.mono; font.pixelSize: view.deskFont.caption }
              delegate: Column {
                id: serverRow
                required property var modelData
                required property int index
                readonly property var peers: modelData.peers
                width: serverList.width
                height: serverList.rowHeight
                PlainText {
                  width: parent.width; elide: Text.ElideRight; font: serverFont.font
                  color: serverRow.modelData.up ? view.desk.green : view.desk.yellow
                  text: (view.privacyMode ? "Server " + (serverRow.index + 1) : serverRow.modelData.label)
                      + (serverRow.modelData.up ? " · UP" : " · API unavailable")
                      + (!view.privacyMode && serverRow.modelData.models.length ? " · " + serverRow.modelData.models.join(", ") : "")
                }
                PlainText {
                  width: parent.width; elide: Text.ElideRight; font: serverFont.font; color: view.textDim
                  text: !serverRow.peers ? "Peers unavailable" : serverRow.peers.count + (serverRow.peers.count === 1 ? " peer · " : " peers · ")
                      + serverRow.peers.connections + (serverRow.peers.connections === 1 ? " connection" : " connections")
                      + (!view.privacyMode && serverRow.peers.count ? " · " + serverRow.peers.addresses.join(", ") : "")
                }
              }
            }
            Repeater {
              model: ((view.ai.providers || {}).ollama || {}).loaded || []
              delegate: RowLayout {
                id: loadedModelRow
                required property var modelData
                Layout.fillWidth: true
                spacing: Style.spacing.sm
                Rectangle { width: 8; height: 8; radius: 4; color: view.desk.green }
                PlainText { text: modelData.name; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; Layout.fillWidth: true; Layout.minimumWidth: 0; elide: Text.ElideRight }
                PlainText { text: "vram " + view.desk.bytes(modelData.vram); color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideLeft; horizontalAlignment: Text.AlignRight; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.maximumWidth: localAiCard.metaWidth }
                // Reserve the selector's arrow slot so every action tag is one column.
                Item { Layout.preferredWidth: localAiCard.arrowWidth * 2 + Style.spacing.xs; Layout.preferredHeight: 1 }
                Tag {
                  Layout.preferredWidth: localAiCard.actionWidth
                  text: view.desk.ollamaBusy && view.desk.ollamaModel === loadedModelRow.modelData.name ? "WORKING" : "UNLOAD"
                  tone: view.desk.ollamaBusy ? view.textFaint : view.desk.red
                  MouseArea { anchors.fill: parent; enabled: view.interactive && !view.desk.ollamaBusy; cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor; onClicked: localAiCard.requestUnload(loadedModelRow.modelData.name) }
                }
              }
            }
            PlainText { visible: !localAiCard.servers.length && !(localAiCard.ol.loaded || []).length; text: "no model loaded"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall }
            // Same columns as a loaded row: indicator · name · meta · action. The
            // selector arrows sit beside LOAD so every action shares one right edge.
            RowLayout {
              id: selectorRow
              visible: !!localAiCard.ol.up && (localAiCard.availableModels || []).length > 0
              Layout.fillWidth: true
              spacing: Style.spacing.sm
              Rectangle { width: 8; height: 8; radius: 4; color: "transparent"; border.width: 1; border.color: view.textFaint }
              PlainText { text: localAiCard.selectedModel.name || "no installed model"; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; font.bold: true; Layout.fillWidth: true; Layout.minimumWidth: 0; elide: Text.ElideRight }
              PlainText {
                text: [localAiCard.selectedModel.parameterSize || "", localAiCard.selectedModel.quantization || "", localAiCard.selectedModel.size ? view.desk.bytes(localAiCard.selectedModel.size) : ""].filter(Boolean).join(" · ")
                color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideLeft
                horizontalAlignment: Text.AlignRight
                Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.maximumWidth: localAiCard.metaWidth
              }
              RowLayout {
                spacing: Style.spacing.xs
                Tag { Layout.preferredWidth: localAiCard.arrowWidth; text: "‹"; tone: view.textDim; MouseArea { anchors.fill: parent; enabled: view.interactive && !view.desk.ollamaBusy && localAiCard.availableModels.length > 1; cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor; onClicked: localAiCard.stepModel(-1) } }
                Tag { Layout.preferredWidth: localAiCard.arrowWidth; text: "›"; tone: view.textDim; MouseArea { anchors.fill: parent; enabled: view.interactive && !view.desk.ollamaBusy && localAiCard.availableModels.length > 1; cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor; onClicked: localAiCard.stepModel(1) } }
              }
              Tag {
                id: loadTag
                Layout.preferredWidth: localAiCard.actionWidth
                text: localAiCard.modelLoaded(localAiCard.selectedModel.name) ? "LOADED" : localAiCard.pendingLargeModel === localAiCard.selectedModel.name ? "CONFIRM" : view.desk.ollamaBusy ? "WORKING" : "LOAD"
                tone: localAiCard.modelLoaded(localAiCard.selectedModel.name) ? view.desk.green : localAiCard.pendingLargeModel === localAiCard.selectedModel.name ? view.desk.yellow : view.desk.cyan
                MouseArea { anchors.fill: parent; enabled: view.interactive && !view.desk.ollamaBusy && !localAiCard.modelLoaded(localAiCard.selectedModel.name); cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor; onClicked: localAiCard.requestLoad() }
              }
            }
            PlainText { Layout.fillWidth: true; visible: !!localAiCard.loadNotice; text: localAiCard.loadNotice; color: view.desk.yellow; font.family: view.mono; font.pixelSize: view.deskFont.caption; wrapMode: Text.Wrap }
            PlainText { Layout.fillWidth: true; visible: !!view.desk.ollamaStatus; text: view.desk.ollamaStatus; color: view.desk.green; font.family: view.mono; font.pixelSize: view.deskFont.caption; wrapMode: Text.Wrap }
            PlainText { Layout.fillWidth: true; visible: !!view.desk.ollamaError; text: view.desk.ollamaError; color: view.desk.red; font.family: view.mono; font.pixelSize: view.deskFont.caption; wrapMode: Text.Wrap }
            Meter {
              id: gpuMeter
              visible: !!view.machine.gpu
              Layout.fillWidth: true
              label: view.machine.gpu ? "GPU " + String(view.machine.gpu.name).replace(/NVIDIA |GeForce |Laptop GPU/g, "") : "GPU"
              value: view.machine.gpu ? view.machine.gpu.util + "% · " + view.desk.bytes(view.machine.gpu.memUsed) + "/" + view.desk.bytes(view.machine.gpu.memTotal) + " · " + view.machine.gpu.temp + "°" : ""
              fraction: view.machine.gpu ? view.machine.gpu.memUsed / Math.max(1, view.machine.gpu.memTotal) : 0
              tone: view.desk.green
            }
            // A Flow, never a RowLayout: four rigid chips in a RowLayout handed the
            // whole column a 514 px minimum inside a 512 px body, so every row laid
            // out 2 px past the clip and lost its right border (the "clipped LOAD").
            // A Flow has no minimum width; if the labels ever grow it wraps instead.
            Flow {
              id: provRow
              Layout.fillWidth: true
              spacing: Style.spacing.sm
              readonly property var ps: view.ai.providers || ({})
              Tag { visible: !!(provRow.ps.claude && provRow.ps.claude.present); text: "claude " + (provRow.ps.claude ? provRow.ps.claude.prompts : 0) + "p"; tone: view.desk.providerColor("claude") }
              Tag { visible: !!(provRow.ps.codex && provRow.ps.codex.present); text: "codex " + (provRow.ps.codex ? provRow.ps.codex.threadCount : 0) + " threads"; tone: view.desk.providerColor("codex") }
              Tag { visible: !!(provRow.ps.grok && provRow.ps.grok.present); text: "grok " + (provRow.ps.grok ? provRow.ps.grok.sessions : 0) + " sess"; tone: view.desk.providerColor("grok") }
              Tag { visible: !!(provRow.ps.grokBot && provRow.ps.grokBot.present); text: "grok bot " + (provRow.ps.grokBot ? provRow.ps.grokBot.sessions : 0) + " bots" + (provRow.ps.grokBot && provRow.ps.grokBot.unread ? " · " + provRow.ps.grokBot.unread + " unread" : ""); tone: view.desk.providerColor("grok-bot") }
              Tag { visible: !!(provRow.ps.opencode && provRow.ps.opencode.present); text: "opencode " + (provRow.ps.opencode ? provRow.ps.opencode.sessions : 0) + " sess"; tone: view.desk.providerColor("opencode") }
              Tag { visible: !!(provRow.ps.pi && provRow.ps.pi.present); text: "pi " + (provRow.ps.pi ? provRow.ps.pi.sessions : 0) + " sess"; tone: view.desk.providerColor("pi") }
              Tag { visible: !!(provRow.ps.omp && provRow.ps.omp.present); text: "omp " + (provRow.ps.omp ? provRow.ps.omp.sessions : 0) + " sess"; tone: view.desk.providerColor("omp") }
              Tag { visible: !!(provRow.ps.muse && provRow.ps.muse.present); text: "muse " + (provRow.ps.muse ? provRow.ps.muse.sessions : 0) + " sess"; tone: view.desk.providerColor("muse") }
              Tag { visible: !!(provRow.ps.cursor && provRow.ps.cursor.present); text: "cursor " + (provRow.ps.cursor ? provRow.ps.cursor.sessions : 0) + " chats" + (provRow.ps.cursor && provRow.ps.cursor.busy ? " · " + provRow.ps.cursor.busy + " working" : ""); tone: view.desk.providerColor("cursor") }
            }
          }
        }

        // ---- fleet: other hosts' AI agents, seen over SSH (fleet-remote.ts) ----
        // Invisible until INFOMARCHY_FLEET_HOSTS names at least one host — an
        // opt-in feature nobody configured should not sit on the desk as an
        // empty card, same reasoning as "no Grok tag until you run Grok".
        Card {
          Layout.row: view.settings.rightIndex("fleet")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("fleet") && view.fleet.length > 0
          moveId: "fleet"
          draggable: true
          title: "FLEET"
          hint: view.fleet.filter(function(h) { return h.ok }).length + "/" + view.fleet.length + " up"
          // Same glow the local Needs You inbox uses, for the same reason: a
          // remote agent waiting on you is the one thing on this card worth
          // pulling your eye across the desk.
          glow: view.fleetNeedsYou > 0
          glowTone: view.desk.yellow
          ColumnLayout {
            width: parent.width
            spacing: Style.spacing.sm
            Repeater {
              model: view.fleet
              delegate: ColumnLayout {
                id: fleetHost
                required property var modelData
                Layout.fillWidth: true
                spacing: Style.spacing.xs
              RowLayout {
                id: fleetRow
                readonly property var modelData: fleetHost.modelData
                Layout.fillWidth: true
                spacing: Style.spacing.sm
                Rectangle { width: 8; height: 8; radius: 4; color: fleetRow.modelData.ok ? view.desk.green : view.desk.red }
                PlainText { text: fleetRow.modelData.label || fleetRow.modelData.host; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; Layout.fillWidth: true; Layout.minimumWidth: 0; elide: Text.ElideRight }
                Flow {
                  Layout.fillWidth: false
                  spacing: Style.spacing.xs
                  visible: fleetRow.modelData.ok && (fleetRow.modelData.providers || []).length > 0
                  Repeater {
                    model: fleetRow.modelData.providers || []
                    delegate: Tag {
                      required property var modelData
                      text: view.desk.providerLabel(modelData.provider) + (modelData.count > 1 ? " ×" + modelData.count : "")
                      tone: view.desk.providerColor(modelData.provider)
                    }
                  }
                }
                PlainText { visible: fleetRow.modelData.ok && (fleetRow.modelData.providers || []).length === 0; text: "idle"; color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                PlainText { visible: !fleetRow.modelData.ok; text: "unreachable"; color: view.desk.red; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                PlainText { text: view.desk.ago(fleetRow.modelData.checkedAt); color: view.textFaint; font.family: view.mono; font.pixelSize: view.deskFont.caption; horizontalAlignment: Text.AlignRight }
              }
              // ---- per-session rows, when the host could answer the richer
              // probe (fleet-sessions.ts). A host that could not simply has no
              // sessions array, and this collapses to nothing — which is the
              // ps-only row exactly as it shipped.
              Repeater {
                model: fleetHost.modelData.ok ? (fleetHost.modelData.sessions || []) : []
                delegate: RowLayout {
                  id: fleetSession
                  required property var modelData
                  readonly property bool blocked: fleetSession.modelData.attention === "blocked"
                  readonly property bool waiting: fleetSession.modelData.attention === "waiting"
                  readonly property bool needsYou: blocked || waiting
                  readonly property color statusTone: blocked ? view.desk.red : view.desk.yellow
                  readonly property bool clickable: view.interactive && !!fleetSession.modelData.tmux
                  Layout.fillWidth: true
                  Layout.leftMargin: Style.spacing.md
                  spacing: Style.spacing.sm
                  PlainText {
                    text: "└"
                    color: view.textFaint
                    font.family: view.mono
                    font.pixelSize: view.deskFont.caption
                  }
                  Rectangle {
                    width: 6; height: 6; radius: 3
                    color: fleetSession.needsYou ? fleetSession.statusTone : fleetSession.modelData.busy ? view.desk.cyan : view.textFaint
                  }
                  PlainText {
                    text: fleetSession.modelData.project || view.desk.providerLabel(fleetSession.modelData.provider)
                    color: fleetSession.needsYou ? view.desk.themeForeground : view.textDim
                    font.family: view.mono
                    font.pixelSize: view.deskFont.caption
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    elide: Text.ElideRight
                  }
                  Tag {
                    visible: fleetSession.needsYou
                    text: fleetSession.blocked ? "BLOCKED" : "NEEDS YOU"
                    tone: fleetSession.statusTone
                  }
                  PlainText {
                    visible: !fleetSession.needsYou && fleetSession.modelData.busy
                    text: "working"
                    color: view.textFaint
                    font.family: view.mono
                    font.pixelSize: view.deskFont.caption
                  }
                  PlainText {
                    visible: !fleetSession.needsYou && !fleetSession.modelData.busy && fleetSession.modelData.stale
                    text: "idle"
                    color: view.textFaint
                    font.family: view.mono
                    font.pixelSize: view.deskFont.caption
                  }
                  HoverHandler { enabled: fleetSession.clickable; cursorShape: Qt.PointingHandCursor }
                  TapHandler {
                    enabled: fleetSession.clickable
                    onTapped: view.openFleetSession(fleetHost.modelData.host, fleetSession.modelData.tmux)
                  }
                }
              }
              }
            }
          }
        }

        // ---- HERMES HOSTS: read-only overview of remote Hermes agent hosts
        // (hermes-hosts.ts). Invisible until INFOMARCHY_HERMES_HOSTS names a
        // host. Nothing on this card writes to or controls a remote machine:
        // approvals are a count and a list, never approve or deny.
        Card {
          id: hermesHostsCard
          Layout.row: view.settings.rightIndex("hermesHosts")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("hermesHosts") && view.hermesHosts.length > 0
          moveId: "hermesHosts"
          draggable: true
          title: "HERMES HOSTS"
          hint: view.hermesHosts.filter(function(h) { return h.connected }).length + "/" + view.hermesHosts.length + " connected"
          glow: view.hermesApprovals > 0
          glowTone: view.desk.yellow
          ColumnLayout {
            width: parent.width
            spacing: Style.spacing.sm
            Repeater {
              model: view.hermesHosts
              delegate: ColumnLayout {
                id: hermesHost
                required property var modelData
                readonly property bool unreachable: modelData.status === "unreachable"
                readonly property bool unreadable: modelData.status === "unreadable"
                // fresh reads normally, stale is dimmed, critical (and any
                // unreachable host) is red. Age is on every row regardless.
                readonly property color tone: unreachable || modelData.level === "critical" ? view.desk.red : modelData.level === "stale" ? view.desk.yellow : view.desk.green
                Layout.fillWidth: true
                spacing: Style.spacing.xs
                opacity: modelData.level === "fresh" || unreachable ? 1 : 0.55
                RowLayout {
                  Layout.fillWidth: true
                  spacing: Style.spacing.sm
                  Rectangle { width: 8; height: 8; radius: 4; color: hermesHost.tone }
                  PlainText { text: hermesHost.modelData.label || hermesHost.modelData.host; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: view.deskFont.bodySmall; Layout.fillWidth: true; Layout.minimumWidth: 0; elide: Text.ElideRight }
                  PlainText { visible: hermesHost.unreachable; text: "unreachable"; color: view.desk.red; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                  PlainText { visible: hermesHost.unreadable; text: "no Hermes state"; color: view.desk.yellow; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                  PlainText { visible: !hermesHost.unreachable && !hermesHost.unreadable && !hermesHost.modelData.connected; text: hermesHost.modelData.gateway || "no gateway"; color: view.desk.red; font.family: view.mono; font.pixelSize: view.deskFont.caption }
                  Tag { visible: !hermesHost.unreachable && !hermesHost.unreadable && hermesHost.modelData.approvals > 0; text: hermesHost.modelData.approvals + (hermesHost.modelData.approvals === 1 ? " approval" : " approvals"); tone: view.desk.yellow }
                  PlainText {
                    // An unreachable host never shows its last good state, only
                    // how long ago it was last seen.
                    text: hermesHost.unreachable ? (hermesHost.modelData.lastSeenSec === null ? "never seen" : "seen " + view.hermesAge(hermesHost.modelData.lastSeenSec)) : view.hermesAge(hermesHost.modelData.ageSec)
                    color: hermesHost.modelData.level === "fresh" ? view.textFaint : hermesHost.tone
                    font.family: view.mono; font.pixelSize: view.deskFont.caption; horizontalAlignment: Text.AlignRight
                  }
                }
                PlainText {
                  visible: !hermesHost.unreachable && !hermesHost.unreadable && hermesHost.modelData.connected
                  Layout.fillWidth: true; Layout.leftMargin: 16
                  text: hermesHost.modelData.working ? (view.privacyMode ? "working" : (hermesHost.modelData.task || hermesHost.modelData.activity || "working")) : "idle"
                  color: hermesHost.modelData.working ? view.textDim : view.textFaint
                  font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight
                }
                Repeater {
                  model: view.privacyMode || hermesHost.unreachable || hermesHost.unreadable ? [] : (hermesHost.modelData.approvalItems || []).slice(0, 3)
                  delegate: PlainText {
                    required property var modelData
                    Layout.fillWidth: true; Layout.leftMargin: 16
                    text: "• " + (modelData.kind ? modelData.kind + ": " : "") + modelData.summary
                    color: view.desk.yellow; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideRight
                  }
                }
              }
            }
          }
        }

        // Remote agents are compact, read-only lines, independent of sessions.
        Card {
          id: remoteRosterCard
          Layout.row: view.settings.rightIndex("remoteRoster")
          Layout.column: 0
          Layout.fillWidth: true
          visible: !!view.ai.remoteRoster
          title: "REMOTE"
          readonly property var roster: view.ai.remoteRoster || ({ state: "unavailable", fetchedAt: 0, counts: {}, needsYou: [], overflow: 0 })
          // Keep the 1080p right column compact; larger desks may show all four.
          readonly property int rowLimit: view.height / Style.fontScale <= 1080 ? 2 : 4
          readonly property var rows: (Array.isArray(roster.needsYou) ? roster.needsYou : []).slice(0, rowLimit)
          readonly property int remaining: Number(roster.overflow || 0) + (Array.isArray(roster.needsYou) ? roster.needsYou.length : 0) - rows.length
          hint: (roster.state === "unavailable" ? "unavailable" : (roster.state === "stale" ? "stale · " : "") + view.desk.ago(roster.fetchedAt)) + (roster.workspace ? " · click to open" : "")
          ColumnLayout {
            anchors { left: parent.left; right: parent.right }
            spacing: Style.spacing.xs
            PlainText {
              Layout.fillWidth: true
              text: remoteRosterCard.roster.state === "unavailable" ? "roster unavailable" : ((remoteRosterCard.roster.counts || {}).busy || 0) + " busy · " + ((remoteRosterCard.roster.counts || {}).idle || 0) + " idle · " + ((remoteRosterCard.roster.counts || {}).offline || 0) + " offline"
              color: view.textDim
              font.family: view.mono
              font.pixelSize: view.deskFont.caption
              elide: Text.ElideRight
            }
            Repeater {
              model: remoteRosterCard.rows
              delegate: PlainText {
                required property var modelData
                Layout.fillWidth: true
                text: modelData.attention + " · " + (modelData.name || modelData.id) + " · " + view.displayPrompt(modelData.lastLine)
                color: modelData.attention === "blocked" ? view.desk.red : view.desk.providerColor("remote")
                font.family: view.mono
                font.pixelSize: view.deskFont.caption
                elide: Text.ElideRight
              }
            }
            PlainText {
              visible: remoteRosterCard.remaining > 0
              text: "+" + remoteRosterCard.remaining
              color: view.textFaint
              font.family: view.mono
              font.pixelSize: view.deskFont.caption
            }
          }
          // The only action the card offers, and only when the operator has said
          // where their own view of these agents is. It focuses a workspace; it
          // never touches the agents themselves.
          MouseArea {
            anchors.fill: parent
            z: 1
            enabled: view.interactive && !!remoteRosterCard.roster.workspace
            hoverEnabled: enabled
            cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
            onClicked: { if (view.desk.focusWorkspace(remoteRosterCard.roster.workspace)) view.navigated() }
          }
        }

        // ---- machine corner (the boring stats) ----
        Card {
          Layout.row: view.settings.rightIndex("machine")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("machine")
          moveId: "machine"
          draggable: true
          title: "MACHINE"
          hint: view.machineHint()
          readonly property var net: view.machine.net || ({})
          readonly property var mem: view.machine.mem || ({})
          readonly property var cpu: view.machine.cpu || ({})
          readonly property var ping: view.machine.ping || ({})
          readonly property var disks: view.machine.disks || []
          readonly property var bat: view.machine.battery
          id: mc
          // Cockpit density: two meters per row, one footer line for the scalars.
          // Seven single-line rows used to push BAT off the bottom of a 1080p desk.
          GridLayout {
            width: parent.width
            columns: 2
            columnSpacing: Style.spacing.lg
            rowSpacing: Style.spacing.sm
            Meter { Layout.fillWidth: true; Layout.preferredWidth: 1; label: "CPU"; value: view.desk.pct(mc.cpu.pct) + " · " + ((mc.cpu.load || [0])[0] || 0).toFixed(2) + (view.machine.temp ? " · " + Math.round(view.machine.temp) + "°" : ""); fraction: (mc.cpu.pct || 0) / 100; tone: (mc.cpu.pct || 0) > 85 ? view.desk.red : view.desk.blue }
            Meter { Layout.fillWidth: true; Layout.preferredWidth: 1; label: "RAM"; value: view.desk.bytes(mc.mem.used) + "/" + view.desk.bytes(mc.mem.total) + " · " + view.desk.pct(mc.mem.pct); fraction: (mc.mem.pct || 0) / 100; tone: (mc.mem.pct || 0) > 90 ? view.desk.red : view.desk.green }
            Repeater {
              model: mc.disks.slice(0, 2)
              delegate: Meter { required property var modelData; Layout.fillWidth: true; Layout.preferredWidth: 1; label: "DISK " + view.displayPath(modelData.mount); value: view.desk.bytes(modelData.used) + "/" + view.desk.bytes(modelData.size) + " · " + view.desk.pct(modelData.pct); fraction: (modelData.pct || 0) / 100; tone: (modelData.pct || 0) > 90 ? view.desk.red : view.desk.yellow }
            }
            Meter {
              Layout.fillWidth: true; Layout.preferredWidth: 1
              label: view.wifiLabel(mc.net)
              value: mc.net.signal !== null && mc.net.signal !== undefined ? mc.net.signal + " dBm" : (mc.net.dev ? "up" : "—")
              // -30 dBm great … -90 dBm dead
              fraction: mc.net.signal !== null && mc.net.signal !== undefined ? Math.max(0, Math.min(1, (Number(mc.net.signal) + 90) / 60)) : (mc.net.dev ? 1 : 0)
              tone: mc.net.signal !== null && mc.net.signal !== undefined && Number(mc.net.signal) < -75 ? view.desk.yellow : view.desk.green
            }
            // Scalars on two footer lines: addresses, then rates · ping · battery.
            RowLayout {
              Layout.columnSpan: 2
              Layout.fillWidth: true
              spacing: Style.spacing.md
              PlainText { text: "WAN " + view.wanText(); color: view.privacyMode || !view.machine.externalIp ? view.textFaint : view.desk.cyan; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideMiddle }
              PlainText { visible: !view.privacyMode && !!mc.net.addr; text: "LAN " + (mc.net.addr || ""); color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption; elide: Text.ElideMiddle }
              Item { Layout.fillWidth: true }
            }
            RowLayout {
              Layout.columnSpan: 2
              Layout.fillWidth: true
              spacing: Style.spacing.md
              PlainText { text: "↓" + view.desk.rate(mc.net.rxRate) + " ↑" + view.desk.rate(mc.net.txRate); color: view.desk.green; font.family: view.mono; font.pixelSize: view.deskFont.caption; font.bold: true }
              PlainText { text: "⇄ " + (mc.ping.ok ? mc.ping.ms.toFixed(0) + " ms" : "timeout"); color: !mc.ping.ok ? view.desk.red : mc.ping.ms > 80 ? view.desk.yellow : view.desk.green; font.family: view.mono; font.pixelSize: view.deskFont.caption; font.bold: true }
              Item { Layout.fillWidth: true }
              PlainText { visible: !!mc.bat; text: mc.bat ? "BAT " + mc.bat.pct + "% " + String(mc.bat.status || "").toLowerCase() : ""; color: mc.bat && mc.bat.pct < 20 && mc.bat.status !== "Charging" ? view.desk.red : view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption }
            }
          }
        }
        Card {
          id: mediaCard
          Layout.row: view.settings.rightIndex("media")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("media")
          moveId: "media"
          draggable: true
          title: "MEDIA CONTROLS"
          readonly property bool demo: !!view.desk.demoMode
          readonly property var player: demo ? null : view.mediaPlayer
          readonly property bool playing: demo ? true : !!(player && player.isPlaying)
          readonly property bool canPrev: demo ? true : !!(player && player.canGoPrevious)
          readonly property bool canNext: demo ? true : !!(player && player.canGoNext)
          readonly property bool canToggle: demo ? true : !!(player && (player.canTogglePlaying || player.canPlay || player.canPause))
          readonly property string identity: demo ? "demo" : view.mediaIdentity(player)
          readonly property string rawTitle: demo ? "Hardening atomic state persistence" : view.desk.plainText(player && player.trackTitle ? player.trackTitle : "", 160)
          readonly property string rawArtist: demo ? "Infomarchy" : view.desk.plainText(player && player.trackArtist ? player.trackArtist : "", 120)
          readonly property string rawAlbum: demo ? "" : view.desk.plainText(player && player.trackAlbum ? player.trackAlbum : "", 120)
          readonly property string displayTitle: rawTitle || (player || demo ? "no title" : "no media player")
          readonly property string displayByline: [rawArtist, rawAlbum].filter(function(part) { return !!part }).join(" · ")
          hint: !player && !demo ? "no player" : ((playing ? "playing" : "paused") + (identity ? " · " + identity : ""))
          function run(action) {
            if (demo || !view.interactive) return
            var p = player
            if (!p) return
            if (action === "previous" && p.canGoPrevious) p.previous()
            else if (action === "next" && p.canGoNext) p.next()
            else if (action === "playPause") {
              if (p.isPlaying && p.canPause) p.pause()
              else if (!p.isPlaying && p.canPlay) p.play()
              else if (p.canTogglePlaying) p.togglePlaying()
            }
          }
          ColumnLayout {
            width: parent.width
            spacing: Style.spacing.xs
            PlainText {
              Layout.fillWidth: true
              Layout.minimumWidth: 0
              text: mediaCard.displayTitle
              color: view.desk.themeForeground
              font.family: view.mono
              font.pixelSize: view.deskFont.bodySmall
              elide: Text.ElideRight
            }
            PlainText {
              Layout.fillWidth: true
              Layout.minimumWidth: 0
              visible: mediaCard.displayByline !== ""
              text: mediaCard.displayByline
              color: view.textDim
              font.family: view.mono
              font.pixelSize: view.deskFont.caption
              elide: Text.ElideRight
            }
            RowLayout {
              Layout.fillWidth: true
              spacing: Style.spacing.xs
              Tag {
                text: "PREV"
                tone: mediaCard.canPrev ? view.desk.cyan : view.textFaint
                opacity: mediaCard.canPrev ? 1 : 0.4
                MouseArea {
                  anchors.fill: parent
                  enabled: view.interactive && mediaCard.canPrev
                  cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                  onClicked: mediaCard.run("previous")
                }
              }
              Tag {
                text: mediaCard.playing ? "PAUSE" : "PLAY"
                tone: mediaCard.canToggle ? (mediaCard.playing ? view.desk.yellow : view.desk.green) : view.textFaint
                opacity: mediaCard.canToggle ? 1 : 0.4
                Layout.fillWidth: true
                MouseArea {
                  anchors.fill: parent
                  enabled: view.interactive && mediaCard.canToggle
                  cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                  onClicked: mediaCard.run("playPause")
                }
              }
              Tag {
                text: "NEXT"
                tone: mediaCard.canNext ? view.desk.cyan : view.textFaint
                opacity: mediaCard.canNext ? 1 : 0.4
                MouseArea {
                  anchors.fill: parent
                  enabled: view.interactive && mediaCard.canNext
                  cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                  onClicked: mediaCard.run("next")
                }
              }
            }
          }
        }
        Card {
          id: containersCard
          Layout.row: view.settings.rightIndex("containers")
          Layout.column: 0
          Layout.fillWidth: true
          visible: view.sectionEnabled("containers")
          moveId: "containers"
          draggable: true
          title: "CONTAINERS"
          readonly property var pack: view.containers
          readonly property var items: Array.isArray(pack.items) ? pack.items : []
          readonly property int visibleLimit: 8
          hint: !pack.present ? "no container engine" : (String(pack.engine || "docker") + " · " + Number(pack.up || 0) + " up · " + Number(pack.total || items.length))
          function rowMeta(item) {
            var parts = []
            if (item.health) parts.push(item.health)
            else if (item.state && item.state !== "running") parts.push(item.state)
            if (item.image) parts.push(item.image)
            return parts.join(" · ")
          }
          function requestToggle(item) {
            if (!item || !item.name || view.desk.containerBusy) return
            view.desk.controlContainer(item.running ? "stop" : "start", item.name)
          }
          ColumnLayout {
            id: containersColumn
            anchors { left: parent.left; right: parent.right }
            spacing: Style.spacing.xs
            Repeater {
              model: containersCard.items.slice(0, containersCard.visibleLimit)
              delegate: RowLayout {
                id: containerRow
                required property var modelData
                Layout.fillWidth: true
                spacing: Style.spacing.sm
                readonly property bool thisBusy: view.desk.containerBusy && view.desk.containerName === String(modelData.name || "")
                Rectangle {
                  width: 8; height: 8; radius: 4
                  color: modelData.running ? (modelData.health === "unhealthy" ? view.desk.yellow : view.desk.green) : "transparent"
                  border.width: modelData.running ? 0 : 1
                  border.color: view.textFaint
                }
                PlainText {
                  text: modelData.label || modelData.name || ""
                  color: view.desk.themeForeground
                  font.family: view.mono
                  font.pixelSize: view.deskFont.bodySmall
                  Layout.fillWidth: true
                  Layout.minimumWidth: 0
                  elide: Text.ElideRight
                }
                PlainText {
                  text: containerRow.thisBusy ? (view.desk.containerAction === "stop" ? "stopping" : "starting") : containersCard.rowMeta(modelData)
                  color: containerRow.thisBusy ? view.desk.yellow : view.textDim
                  font.family: view.mono
                  font.pixelSize: view.deskFont.caption
                  elide: Text.ElideLeft
                  horizontalAlignment: Text.AlignRight
                  Layout.fillWidth: true
                  Layout.minimumWidth: 0
                  Layout.maximumWidth: Math.round(140 * Style.fontScale)
                }
                PowerToggle {
                  lit: !!modelData.running
                  busy: containerRow.thisBusy
                  opacity: view.desk.containerBusy && !containerRow.thisBusy ? 0.45 : 1
                  MouseArea {
                    anchors.fill: parent
                    enabled: view.interactive && !view.desk.containerBusy
                    cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                    onClicked: containersCard.requestToggle(containerRow.modelData)
                  }
                }
              }
            }
            PlainText {
              visible: containersCard.items.length === 0
              text: containersCard.pack.present ? "no containers" : "docker / podman not found"
              color: view.textFaint
              font.family: view.mono
              font.pixelSize: view.deskFont.bodySmall
            }
            PlainText {
              visible: containersCard.items.length > containersCard.visibleLimit
              text: "+" + (containersCard.items.length - containersCard.visibleLimit) + " more"
              color: view.textFaint
              font.family: view.mono
              font.pixelSize: view.deskFont.caption
            }
            PlainText { Layout.fillWidth: true; visible: !!view.desk.containerStatus; text: view.desk.containerStatus; color: view.desk.green; font.family: view.mono; font.pixelSize: view.deskFont.caption; wrapMode: Text.Wrap }
            PlainText { Layout.fillWidth: true; visible: !!view.desk.containerError; text: view.desk.containerError; color: view.desk.red; font.family: view.mono; font.pixelSize: view.deskFont.caption; wrapMode: Text.Wrap }
          }
        }


        // Legend — readable, one line, under the last card. Wording follows the
        // surface. The version sits at the far end: present on every screen,
        // never in the way of the data, and the way into ABOUT.
        RowLayout {
          Layout.row: 98; Layout.column: 0
          Layout.fillWidth: true
          spacing: Style.spacing.md
          PlainText {
            Layout.fillWidth: true
            elide: Text.ElideRight
            text: view.ai.shortcutHint
                ? (width < 400 ? "Missing shortcuts · See README" : view.ai.shortcutHint)
                : (view.keyboardAvailable ? "SUPER+I hide desk  ·  SUPER+D / ESC close" : "SUPER+I hide desk  ·  SUPER+D show desktop") + "  ·  SUPER+SHIFT+I privacy ×3 off  ·  right-click a card to inspect"
            color: view.textDim; font.family: view.mono; font.pixelSize: view.deskFont.caption
          }
          PlainText {
            id: versionLabel
            visible: !!view.desk.version
            text: "Infomarchy v" + view.desk.version + (view.interactive ? "  ·  ABOUT" : "")
            color: aboutHover.containsMouse ? view.desk.themeForeground : view.textFaint
            font.family: view.mono; font.pixelSize: view.deskFont.caption
            MouseArea {
              id: aboutHover
              anchors.fill: parent
              enabled: view.interactive
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: view.aboutOpen = true
            }
          }
        }
        Item { Layout.row: 99; Layout.column: 0; Layout.fillHeight: true }
        }
      }
    }
  }

  MouseArea {
    z: 100
    anchors.fill: parent
    visible: view.settingsOpen && view.interactive
    acceptedButtons: Qt.AllButtons
    onClicked: view.settingsOpen = false
  }
  Rectangle {
    id: settingsPanel
    z: 101
    anchors.centerIn: parent
    visible: view.settingsOpen && view.interactive
    // Three columns wide, so the drawer fits 1600x1000 without scrolling. The
    // Flickable stays only as a safety net for smaller screens.
    width: Math.min(parent.width - view.gap * 4, Math.round(1480 * Style.fontScale))
    height: Math.min(parent.height - view.gap * 4, settingsFlick.contentHeight + settingsHeader.implicitHeight + Style.spacing.md + view.pad * 2)
    radius: view.radius
    color: Util.alpha(view.desk.themeBackground, 0.97)
    border.color: Util.alpha(view.desk.themeForeground, 0.8)
    border.width: 1
    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons; onClicked: function(mouse) { mouse.accepted = true } }
    ColumnLayout {
      anchors { fill: parent; margins: view.pad }
      spacing: Style.spacing.md
      RowLayout {
        id: settingsHeader
        Layout.fillWidth: true
        PlainText { text: "SETTINGS"; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: Style.font.subtitle; font.bold: true }
        Item { Layout.fillWidth: true }
        Tag {
          text: "A−"; tone: view.desk.themeForeground; opacity: enabled ? 1 : 0.4
          enabled: view.settings.deskFontPercent > 80
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.stepFont(-10) }
        }
        PlainText {
          text: view.settings.deskFontPercent + "%"; color: view.desk.themeForeground
          font.family: view.mono; font.pixelSize: Style.font.body; horizontalAlignment: Text.AlignHCenter
          Layout.preferredWidth: Math.round(44 * Style.fontScale)
        }
        Tag {
          text: "A+"; tone: view.desk.themeForeground; opacity: enabled ? 1 : 0.4
          enabled: view.settings.deskFontPercent < 150
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.stepFont(10) }
        }
        PlainText {
          Layout.leftMargin: view.gap
          text: "TRANSPARENCY " + transparencySlider.percent + "%"
          color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: Style.font.caption
          Layout.preferredWidth: Math.round(124 * Style.fontScale)
        }
        MouseArea {
          id: transparencySlider
          Layout.preferredWidth: Math.round(140 * Style.fontScale)
          Layout.preferredHeight: Math.round(24 * Style.fontScale)
          cursorShape: Qt.PointingHandCursor
          // Preview the fill locally. Only commit the final position on release.
          readonly property int percent: pressed ? position(mouseX) : view.settings.cardTransparency
          function position(x) { return Math.round(100 * Math.max(0, Math.min(1, x / Math.max(1, width)))) }
          onReleased: function(mouse) { view.settings.setCardTransparency(position(mouse.x)) }
          Rectangle {
            width: parent.width; height: Style.spacing.sm; anchors.verticalCenter: parent.verticalCenter
            color: Util.alpha(view.desk.themeForeground, 0.22); radius: height / 2
            Rectangle { height: parent.height; width: parent.width * transparencySlider.percent / 100; color: Commons.Color.accent; radius: parent.radius }
          }
          Rectangle {
            width: Style.font.body; height: width; radius: width / 2
            anchors.verticalCenter: parent.verticalCenter
            x: (parent.width - width) * transparencySlider.percent / 100
            color: view.desk.themeForeground
          }
        }
        Tag {
          text: view.settings.brightText ? "BRIGHT ON" : "BRIGHT OFF"
          tone: view.settings.brightText ? Commons.Color.accent : view.desk.themeForeground
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.toggleBrightText() }
        }
        Tag {
          text: "RESET DISPLAY"; tone: view.desk.themeForeground
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.resetDisplay() }
        }
        Item { Layout.fillWidth: true }
        Tag { text: "CLOSE"; tone: view.desk.themeForeground; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settingsOpen = false } }
      }
      Flickable {
        id: settingsFlick
        Layout.fillWidth: true
        Layout.fillHeight: true
        contentWidth: width
        contentHeight: settingsBody.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        SettingsBody {
          id: settingsBody
          width: settingsFlick.width
          settings: view.settings
          desk: view.desk
          keyboardAvailable: view.keyboardAvailable !== false
        }
      }
    }
  }

  // ---- About: version, where the code lives, who made it ----
  Rectangle {
    id: aboutPanel
    z: 101
    anchors.centerIn: parent
    visible: view.aboutOpen && view.interactive
    width: Math.min(parent.width - view.gap * 4, Math.round(420 * Style.fontScale))
    implicitHeight: aboutColumn.implicitHeight + view.pad * 2
    radius: view.radius
    color: Util.alpha(view.desk.themeBackground, 0.97)
    border.color: Util.alpha(view.desk.themeForeground, 0.8)
    border.width: 1

    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons; onClicked: function(mouse) { mouse.accepted = true } }
    ColumnLayout {
      id: aboutColumn
      anchors { fill: parent; margins: view.pad }
      spacing: Style.spacing.md
      RowLayout {
        Layout.fillWidth: true
        PlainText { text: "INFOMARCHY"; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: Style.font.subtitle; font.bold: true }
        Item { Layout.fillWidth: true }
        PlainText { text: "v" + view.desk.version; color: view.desk.green; font.family: view.mono; font.pixelSize: Style.font.subtitle; font.bold: true }
      }
      PlainText {
        Layout.fillWidth: true
        text: "Your wallpaper, promoted to information desk."
        color: view.textDim; font.family: view.mono; font.pixelSize: Style.font.caption
        wrapMode: Text.Wrap
      }
      AboutLink { label: "REPOSITORY"; url: view.desk.repoUrl; caption: "github.com/nixfred/infomarchy" }
      AboutLink { label: "AUTHOR"; url: view.desk.authorUrl; caption: "nixfred.com" }
      RowLayout {
        Layout.fillWidth: true
        PlainText { text: "MIT licensed"; color: view.textFaint; font.family: view.mono; font.pixelSize: Style.font.caption }
        Item { Layout.fillWidth: true }
        Tag {
          text: "CLOSE"
          tone: view.desk.themeForeground
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.aboutOpen = false }
        }
      }
    }
  }
  // Click anywhere outside the panel, or press Esc, to dismiss it.
  MouseArea {
    z: 100
    anchors.fill: parent
    visible: view.aboutOpen && view.interactive
    acceptedButtons: Qt.AllButtons
    onClicked: view.aboutOpen = false
  }

  MouseArea {
    z: 100
    anchors.fill: parent
    visible: sessionInspector.visible && view.interactive
    acceptedButtons: Qt.AllButtons
    onClicked: view.inspectedSession = null
  }
  Rectangle {
    id: sessionInspector
    z: 101
    anchors.centerIn: parent
    visible: !!view.liveInspectedSession && view.sectionEnabled("sessions")
    width: Math.min(parent.width - view.gap * 4, Math.round(620 * Style.fontScale))
    implicitHeight: inspectorColumn.implicitHeight + view.pad * 2
    radius: view.radius
    color: Util.alpha(view.desk.themeBackground, 0.97)
    border.color: Util.alpha(view.liveInspectedSession ? view.desk.providerColor(view.liveInspectedSession.provider) : view.desk.themeForeground, 0.8)
    border.width: 1
    readonly property var session: view.liveInspectedSession || ({})
    readonly property color tone: view.desk.providerColor(session.provider)
    // Disarm destructive confirmation when switching target or closing, but NOT
    // on liveInspectedSession re-resolution every 4s snapshot tick.
    Connections {
      target: view
      function onInspectedSessionChanged() { stopTag.armed = false; endTag.armed = false }
    }

    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons; onClicked: function(mouse) { mouse.accepted = true } }
    ColumnLayout {
      id: inspectorColumn
      // The panel is rounded, so a plain `pad` inset puts the corner controls
      // (CLOSE top-right, the action row bottom-left) inside the curve, where
      // they read as crammed against the border. Clearing the arc costs a few
      // pixels and is a no-op on a square theme, where radius is 0.
      anchors { fill: parent; margins: view.pad + Math.round(view.radius * 0.5) }
      spacing: Style.spacing.md
      RowLayout {
        Layout.fillWidth: true
        spacing: Style.spacing.sm
        Rectangle { width: 9; height: 9; radius: 5; color: sessionInspector.tone }
        PlainText { text: view.desk.providerLabel(sessionInspector.session.provider) + " SESSION"; color: sessionInspector.tone; font.family: view.mono; font.pixelSize: Style.font.subtitle; font.bold: true }
        Item { Layout.fillWidth: true }
        PlainText { text: view.desk.dur(sessionInspector.session.uptimeSec) + " · pid " + (sessionInspector.session.pid || "—"); color: view.textDim; font.family: view.mono; font.pixelSize: Style.font.caption }
        // Square-ish and glyph-led so it reads as a window control rather than
        // another action chip: the chips along the bottom all DO something to
        // the session, this one only dismisses the drawer.
        Tag {
          id: closeTag
          text: "\u2715  CLOSE"
          // MouseArea, not HoverHandler: declarative pointer handlers get no
          // events on this Quickshell/Wayland stack.
          tone: closeMouse.containsMouse ? view.desk.red : view.textDim
          Layout.leftMargin: Style.spacing.sm
          MouseArea {
            id: closeMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: view.inspectedSession = null
          }
        }
      }
      PlainText { Layout.fillWidth: true; text: view.displayPath(sessionInspector.session.cwd || "") || "unknown project"; color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: Style.font.subtitle; elide: Text.ElideMiddle }
      PlainText { Layout.fillWidth: true; text: view.displayTitle((sessionInspector.session.window || {}).title) || "no window title"; color: view.textDim; font.family: view.mono; font.pixelSize: Style.font.bodySmall; elide: Text.ElideRight }
      PlainText { Layout.fillWidth: true; visible: (sessionInspector.session.hosts || []).length > 0; text: view.sessionHostDetail(sessionInspector.session); color: sessionInspector.tone; font.family: view.mono; font.pixelSize: Style.font.bodySmall; elide: Text.ElideRight }
      PlainText { Layout.fillWidth: true; text: view.sessionResourceLine(sessionInspector.session.resources, true); color: view.textDim; font.family: view.mono; font.pixelSize: Style.font.bodySmall }
      PlainText {
        Layout.fillWidth: true
        text: {
          var s = sessionInspector.session, w = s.window || {}, g = s.git || null
          var parts = ["workspace " + (w.workspace === null || w.workspace === undefined ? "—" : w.workspace)]
          if (s.session) parts.push("session " + String(s.session).slice(0, 13) + "…")
          if (g) parts.push("git " + g.branch + (g.dirty ? " · " + g.dirty + " changed" : " · clean") + (g.conflicts ? " · " + g.conflicts + " conflicts" : ""))
          return parts.join("   ·   ")
        }
        color: sessionInspector.session.git && sessionInspector.session.git.conflicts ? view.desk.red : view.textDim
        font.family: view.mono; font.pixelSize: Style.font.bodySmall; wrapMode: Text.Wrap
      }
      ColumnLayout {
        Layout.fillWidth: true
        visible: !!(sessionInspector.session.window && sessionInspector.session.window.address)
        spacing: Style.spacing.xs
        PlainText { text: "MOVE TO WORKSPACE"; color: view.textFaint; font.family: view.mono; font.pixelSize: Style.font.caption; font.bold: true }
        Flow {
          Layout.fillWidth: true
          spacing: Style.spacing.xs
          Repeater {
            model: 10
            delegate: Tag {
              required property int modelData
              readonly property int workspaceNumber: modelData + 1
              text: String(workspaceNumber)
              tone: Number((sessionInspector.session.window || {}).workspace) === workspaceNumber ? sessionInspector.tone : view.textDim
              opacity: Number((sessionInspector.session.window || {}).workspace) === workspaceNumber ? 1 : 0.72
              MouseArea {
                anchors.fill: parent
                enabled: view.interactive && Number((sessionInspector.session.window || {}).workspace) !== parent.workspaceNumber
                cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                onClicked: {
                  if (view.desk.moveWindowToWorkspace(sessionInspector.session.window.address, parent.workspaceNumber)) view.inspectedSession = null
                }
              }
            }
          }
        }
      }
      RowLayout {
        Layout.fillWidth: true
        spacing: Style.spacing.md
        Tag {
          visible: !!(sessionInspector.session.window && sessionInspector.session.window.address)
          text: "FOCUS WINDOW"
          tone: sessionInspector.tone
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: { view.desk.focusSession(sessionInspector.session); view.navigated() } }
        }
        Tag {
          visible: view.desk.canOpenProject(sessionInspector.session.cwd)
          text: "OPEN PROJECT TERMINAL"
          tone: view.desk.green
          MouseArea {
            anchors.fill: parent; cursorShape: Qt.PointingHandCursor
            onClicked: if (view.openProjectAndNavigate(sessionInspector.session.cwd)) view.inspectedSession = null
          }
        }
        Tag {
          visible: !view.privacyMode
          text: view.previewsEnabled ? "PREVIEWS ON" : "PREVIEWS OFF"
          tone: view.previewsEnabled ? view.desk.green : view.textFaint
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.previewsEnabled = !view.previewsEnabled }
        }
        // Cleanup, two clicks, only for sessions nobody is attached to.
        Tag {
          id: stopTag
          property bool armed: false
          visible: view.desk.canStopSession(sessionInspector.session)
          text: armed ? "CONFIRM STOP" : "STOP SESSION"
          tone: armed ? view.desk.red : view.desk.yellow
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: { if (stopTag.armed) { view.desk.stopSession(sessionInspector.session); stopTag.armed = false; view.inspectedSession = null } else stopTag.armed = true } }
          Timer { interval: 4000; running: stopTag.armed; onTriggered: stopTag.armed = false }
        }
        // Any inspected session can be ended from here, not only a stale one:
        // if the desk is where you noticed it, the desk is where you should be
        // able to stop it. Still two clicks, still SIGTERM, and stop-session.ts
        // re-checks that the pid and its start time describe the same agent
        // process the card did before it signals anything.
        Tag {
          id: endTag
          property bool armed: false
          readonly property bool live: sessionInspector.session.stale !== true
          visible: !view.desk.canStopSession(sessionInspector.session) && view.desk.canEndProcess(sessionInspector.session)
          // A live agent is the one worth being loud about: it says what it is
          // about to kill rather than a generic confirmation.
          text: armed
            ? (endTag.live ? "CONFIRM: END " + String(sessionInspector.session.project || "THIS SESSION").toUpperCase() : "CONFIRM END (SIGTERM)")
            : "END PROCESS"
          tone: armed ? view.desk.red : (endTag.live ? view.desk.yellow : view.textDim)
          MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: { if (endTag.armed) { view.desk.endProcess(sessionInspector.session); endTag.armed = false; view.inspectedSession = null } else endTag.armed = true } }
          Timer { interval: 4000; running: endTag.armed; onTriggered: endTag.armed = false }
        }
        Item { Layout.fillWidth: true }
        PlainText { text: "right-click another card to inspect"; color: view.textFaint; font.family: view.mono; font.pixelSize: Style.font.caption }
      }
    }
  }

  MouseArea {
    z: 100
    anchors.fill: parent
    visible: promptDrawer.visible && view.interactive
    acceptedButtons: Qt.AllButtons
    onClicked: view.selectedPrompt = null
  }
  Rectangle {
    id: promptDrawer
    z: 101
    anchors.centerIn: parent
    visible: !!view.selectedPrompt && view.sectionEnabled("recent")
    width: Math.min(parent.width - view.gap * 4, Math.round(720 * Style.fontScale))
    implicitHeight: promptColumn.implicitHeight + view.pad * 2
    radius: view.radius
    color: Util.alpha(view.desk.themeBackground, 0.97)
    border.color: Util.alpha(view.selectedPrompt ? view.desk.providerColor(view.selectedPrompt.provider) : view.textDim, 0.8)
    readonly property var prompt: view.selectedPrompt || ({})
    readonly property var group: (view.ai.recent || []).filter(function(item) { return item.provider === promptDrawer.prompt.provider && item.session && item.session === promptDrawer.prompt.session }).slice(0, 5)
    MouseArea { anchors.fill: parent; acceptedButtons: Qt.AllButtons; onClicked: function(mouse) { mouse.accepted = true } }
    ColumnLayout {
      id: promptColumn
      anchors { fill: parent; margins: view.pad }
      spacing: Style.spacing.md
      RowLayout {
        Layout.fillWidth: true
        PlainText { text: view.desk.providerLabel(promptDrawer.prompt.provider) + " PROMPT ACTIONS"; color: view.desk.providerColor(promptDrawer.prompt.provider); font.family: view.mono; font.pixelSize: Style.font.subtitle; font.bold: true }
        Item { Layout.fillWidth: true }
        Tag { text: "CLOSE"; tone: view.textDim; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.selectedPrompt = null } }
      }
      PlainText { Layout.fillWidth: true; text: view.displayPrompt(promptDrawer.prompt.text); color: view.desk.themeForeground; font.family: view.mono; font.pixelSize: Style.font.body; wrapMode: Text.Wrap }
      RowLayout {
        spacing: Style.spacing.sm
        Tag { text: "COPY EXCERPT"; tone: view.desk.cyan; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.desk.copyText(promptDrawer.prompt.text) } }
        Tag { text: view.settings.promptPinned(view.promptKey(promptDrawer.prompt)) ? "UNPIN" : "PIN"; tone: view.desk.yellow; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.settings.togglePromptPin(view.promptKey(promptDrawer.prompt)) } }
        Tag { visible: view.desk.canOpenProject(promptDrawer.prompt.project); text: "OPEN PROJECT"; tone: view.desk.green; MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: if (view.openProjectAndNavigate(promptDrawer.prompt.project)) view.selectedPrompt = null } }
        Item { Layout.fillWidth: true }
      }
      PlainText { visible: promptDrawer.group.length > 1; text: "SAME SESSION · " + promptDrawer.group.length + " RECENT PROMPTS"; color: view.textFaint; font.family: view.mono; font.pixelSize: Style.font.caption; font.bold: true }
      Repeater {
        model: promptDrawer.group
        delegate: PlainText { required property var modelData; Layout.fillWidth: true; text: "• " + view.displayPrompt(modelData.text); color: view.textDim; font.family: view.mono; font.pixelSize: Style.font.bodySmall; elide: Text.ElideRight }
      }
    }
  }
}
