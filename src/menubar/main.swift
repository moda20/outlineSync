import AppKit
import Foundation

// The menu bar helper of outlineSync. It reads two files the app writes next to its database:
// status.json says whether the app is running and how its last sync went, and config.safe.json
// holds the configuration with its secrets already masked. Nothing else is opened, so nothing
// here ever sees a secret. The helper can also control the daemon itself: a sync or a stop is a
// signal to the process the status file names, and starting it, or changing whether it starts
// at login, goes through launchctl for the daemon agent named by OUTLINESYNC_DAEMON_LABEL.
//
// With the argument --check it prints what the menu would show and exits, without creating a
// status item. OUTLINESYNC_STATUS and OUTLINESYNC_SAFE_CONFIG name the two files. With
// --action <sync|start|stop|autostart-on|autostart-off> it performs one of those controls
// headlessly instead, printing result=ok or result=failed for a script or a test to read.

let HEARTBEAT_STALE_SECONDS: TimeInterval = 60
let MISSING_FILE_POLL_SECONDS: TimeInterval = 5
let EVENT_DEBOUNCE_SECONDS: TimeInterval = 0.2

// Every field is optional: a file written by an older version of the app still decodes.
struct SyncStatus: Decodable {
    struct LastSync: Decodable {
        var trigger: String?
        var at: String?
        var docsWritten: Int?
        var docsDeleted: Int?
        var docsUnconfirmed: Int?
        var errors: Int?
    }

    var version: String?
    var state: String?
    var pid: Int32?
    var startedAt: String?
    var heartbeatAt: String?
    var lastSync: LastSync?
    var docs: Int?
    var collections: Int?
    var syncRoot: String?
    var logFile: String?
}

struct HelperPaths {
    var status: String
    var safeConfig: String

    static func resolve(
        _ environment: [String: String] = ProcessInfo.processInfo.environment,
        home: String = NSHomeDirectory()
    ) -> HelperPaths {
        let status = environment["OUTLINESYNC_STATUS"] ?? home + "/Library/Application Support/outlineSync/status.json"
        let folder = (status as NSString).deletingLastPathComponent
        return HelperPaths(status: status, safeConfig: environment["OUTLINESYNC_SAFE_CONFIG"] ?? folder + "/config.safe.json")
    }
}

func daemonAgentLabel(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> String? {
    guard let label = environment["OUTLINESYNC_DAEMON_LABEL"], !label.isEmpty else { return nil }
    return label
}

// The app writes "2026-12-24T10:00:00.000Z"; a date without the fraction is accepted too.
enum IsoDate {
    private static func formatter(fraction: Bool) -> ISO8601DateFormatter {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = fraction ? [.withInternetDateTime, .withFractionalSeconds] : [.withInternetDateTime]
        return formatter
    }

    static func parse(_ text: String?) -> Date? {
        guard let text else { return nil }
        return formatter(fraction: true).date(from: text) ?? formatter(fraction: false).date(from: text)
    }
}

func processExists(_ pid: Int32) -> Bool {
    kill(pid, 0) == 0 || errno == EPERM
}

func ago(_ date: Date?, now: Date = Date()) -> String? {
    guard let date else { return nil }
    let seconds = max(0, now.timeIntervalSince(date))
    if seconds < 5 { return "just now" }
    if seconds < 3600 { return "\(Int(seconds / 60)) m ago" }
    if seconds < 86_400 { return "\(Int(seconds / 3600)) h \(Int((seconds.truncatingRemainder(dividingBy: 3600)) / 60)) m ago" }
    return "\(Int(seconds / 86_400)) d ago"
}

func elapsed(_ from: Date?, now: Date = Date()) -> String? {
    guard let from else { return nil }
    let seconds = max(0, now.timeIntervalSince(from))
    if seconds < 3600 { return "\(Int(seconds / 60)) m" }
    return "\(Int(seconds / 3600)) h \(Int((seconds.truncatingRemainder(dividingBy: 3600)) / 60)) m"
}

// What the status file says about the app, after asking the system whether its process is alive.
enum Health {
    case running(pid: Int32, uptime: String?, heartbeatAgo: String?)
    case starting(pid: Int32)
    case stopped(lastSyncAgo: String?)
    case unresponsive(pid: Int32, heartbeatAgo: String)
    case gone(pid: Int32)
    case noProcess
    case unreadable
    case neverRan

    static func read(
        _ paths: HelperPaths,
        now: Date = Date(),
        alive: (Int32) -> Bool = processExists
    ) -> (health: Health, status: SyncStatus?) {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: paths.status)) else { return (.neverRan, nil) }
        guard let status = try? JSONDecoder().decode(SyncStatus.self, from: data) else { return (.unreadable, nil) }
        guard status.state != "stopped" else { return (.stopped(lastSyncAgo: ago(IsoDate.parse(status.lastSync?.at), now: now)), status) }
        guard let pid = status.pid, pid > 0 else { return (.noProcess, status) }
        guard alive(pid) else { return (.gone(pid: pid), status) }
        if status.state == "starting" { return (.starting(pid: pid), status) }
        guard let heartbeat = IsoDate.parse(status.heartbeatAt) else {
            return (.running(pid: pid, uptime: elapsed(IsoDate.parse(status.startedAt), now: now), heartbeatAgo: nil), status)
        }
        let age = now.timeIntervalSince(heartbeat)
        if age > HEARTBEAT_STALE_SECONDS { return (.unresponsive(pid: pid, heartbeatAgo: ago(heartbeat, now: now) ?? "long ago"), status) }
        return (.running(pid: pid, uptime: elapsed(IsoDate.parse(status.startedAt), now: now), heartbeatAgo: ago(heartbeat, now: now)), status)
    }

    var name: String {
        switch self {
        case .running: return "running"
        case .starting: return "starting"
        case .stopped: return "stopped"
        case .unresponsive, .gone, .noProcess, .unreadable: return "error"
        case .neverRan: return "neverRan"
        }
    }

    var title: String {
        switch self {
        case .running: return "outlineSync is running"
        case .starting: return "outlineSync is starting"
        case .stopped: return "outlineSync is stopped"
        case .unresponsive: return "outlineSync is not responding"
        case .gone: return "outlineSync stopped unexpectedly"
        case .noProcess: return "outlineSync status is incomplete"
        case .unreadable: return "outlineSync status cannot be read"
        case .neverRan: return "outlineSync has not run yet"
        }
    }

    var detail: String? {
        switch self {
        case let .running(pid, uptime, heartbeatAgo):
            var parts = ["process \(pid)"]
            if let uptime { parts.append("up \(uptime)") }
            if let heartbeatAgo { parts.append("last beat \(heartbeatAgo)") }
            return parts.joined(separator: ", ")
        case let .starting(pid): return "process \(pid), waiting for its first sync"
        case let .stopped(lastSyncAgo): return lastSyncAgo.map { "last sync \($0)" }
        case let .unresponsive(pid, heartbeatAgo): return "process \(pid) is alive but last reported \(heartbeatAgo); it may be hung"
        case let .gone(pid): return "process \(pid) is gone; it crashed or was killed"
        case .noProcess: return "the status file names no process"
        case .unreadable: return "the status file is not valid"
        case .neverRan: return nil
        }
    }

    var isRunning: Bool {
        guard case .running = self else { return false }
        return true
    }

    // The pid to signal: a state that names a process the system still reports as alive.
    var livePid: Int32? {
        switch self {
        case let .running(pid, _, _), let .starting(pid), let .unresponsive(pid, _):
            return pid
        case .stopped, .gone, .noProcess, .unreadable, .neverRan:
            return nil
        }
    }
}

func documentsLine(_ status: SyncStatus?) -> String {
    guard let status, let docs = status.docs, let collections = status.collections else {
        return "No documents tracked yet"
    }
    let noun = docs == 1 ? "document" : "documents"
    return "\(docs) \(noun) in \(collections) collection\(collections == 1 ? "" : "s")"
}

func lastSyncLine(_ status: SyncStatus?, now: Date = Date()) -> String {
    guard let last = status?.lastSync, let at = IsoDate.parse(last.at) else { return "Never synced" }
    var line = "Last sync \(ago(at, now: now) ?? "at \(last.at ?? "?")")"
    if let trigger = last.trigger, !trigger.isEmpty { line += " (\(trigger))" }
    var counts: [String] = []
    if let written = last.docsWritten { counts.append("\(written) written") }
    if let deleted = last.docsDeleted { counts.append("\(deleted) deleted") }
    if let unconfirmed = last.docsUnconfirmed, unconfirmed > 0 { counts.append("\(unconfirmed) unconfirmed") }
    if let errors = last.errors, errors > 0 { counts.append("\(errors) error\(errors == 1 ? "" : "s")") }
    return counts.isEmpty ? line : "\(line): \(counts.joined(separator: ", "))"
}

func logLine(_ status: SyncStatus?) -> String {
    guard let log = status?.logFile, !log.isEmpty else { return "Log: standard output" }
    return "Log: \((log as NSString).abbreviatingWithTildeInPath)"
}

// The masked configuration, as text for the window. Sorted keys keep the order the same however
// the app wrote the file.
func configurationText(at path: String) -> String {
    guard let data = FileManager.default.contents(atPath: path) else {
        return "There is no configuration to show yet.\n\nStart the app once with \"outline-sync start\"; it writes a copy of its configuration here with the secrets masked."
    }
    if let object = try? JSONSerialization.jsonObject(with: data),
        let pretty = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]),
        let text = String(data: pretty, encoding: .utf8) {
        return text + "\n"
    }
    return (String(data: data, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
}

// Running launchctl, and the daemon controls built on it that the menu items and the --action
// mode share: every control takes exactly what it needs (a pid, a label, a uid) and returns nil
// on success or one line saying what went wrong.
func launchctl(_ arguments: [String]) -> (code: Int32, text: String)? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    process.arguments = arguments
    let output = Pipe()
    let errors = Pipe()
    process.standardOutput = output
    process.standardError = errors
    do {
        try process.run()
    } catch {
        return nil
    }
    process.waitUntilExit()
    let text = (String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")
        + (String(data: errors.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")
    return (process.terminationStatus, text)
}

func lastLine(of text: String) -> String? {
    for line in text.split(separator: "\n").reversed() {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty { return trimmed }
    }
    return nil
}

func syncNow(pid: Int32) -> String? {
    if kill(pid, SIGUSR1) != 0 {
        return "cannot signal process \(pid) (\(String(cString: strerror(errno))))"
    }
    return nil
}

func stopDaemon(pid: Int32) -> String? {
    if kill(pid, SIGTERM) != 0 {
        return "cannot signal process \(pid) (\(String(cString: strerror(errno))))"
    }
    return nil
}

func startDaemon(uid: uid_t, label: String) -> String? {
    guard let result = launchctl(["kickstart", "-k", "gui/\(uid)/\(label)"]) else {
        return "launchctl could not be run"
    }
    if result.code != 0 {
        return lastLine(of: result.text) ?? "launchctl kickstart failed"
    }
    return nil
}

// launchctl print-disabled answers with one quoted label per line, as "\"label\" => enabled" or
// "\"label\" => disabled". A label it does not list at all has never been disabled, so it is on.
func autostartEnabled(uid: uid_t, label: String) -> Bool? {
    guard let result = launchctl(["print-disabled", "gui/\(uid)"]), result.code == 0 else { return nil }
    for raw in result.text.split(separator: "\n") {
        let line = raw.trimmingCharacters(in: .whitespaces)
        guard line.hasPrefix("\"\(label)\"") else { continue }
        if line.contains("=> disabled") || line.contains("=> true") { return false }
        if line.contains("=> enabled") || line.contains("=> false") { return true }
    }
    return true
}

func setAutostart(uid: uid_t, label: String, enabled: Bool) -> String? {
    let verb = enabled ? "enable" : "disable"
    guard let result = launchctl([verb, "gui/\(uid)/\(label)"]) else {
        return "launchctl could not be run"
    }
    if result.code != 0 {
        return lastLine(of: result.text) ?? "launchctl \(verb) failed"
    }
    return nil
}

@MainActor
final class MenuBarHelper: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let paths: HelperPaths
    private let daemonLabel: String?
    private var statusItem: NSStatusItem?
    private var watcher: DispatchSourceFileSystemObject?
    private var poll: DispatchSourceTimer?
    private var debounce: DispatchWorkItem?
    private var window: NSWindow?
    private var textView: NSTextView?

    init(paths: HelperPaths, daemonLabel: String?) {
        self.paths = paths
        self.daemonLabel = daemonLabel
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = NSImage(systemSymbolName: "doc.text", accessibilityDescription: "outlineSync")
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        statusItem = item
        watchStatusFile()
    }

    func applicationWillTerminate(_ notification: Notification) {
        watcher?.cancel()
        watcher = nil
        poll?.cancel()
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let (health, status) = Health.read(paths)
        add(menu, health.title)
        if let detail = health.detail { add(menu, detail) }
        if case .neverRan = health {
            add(menu, "No status file at \((paths.status as NSString).abbreviatingWithTildeInPath)")
        }
        menu.addItem(.separator())
        add(menu, documentsLine(status))
        add(menu, lastSyncLine(status))
        add(menu, logLine(status))
        menu.addItem(.separator())
        menu.addItem(enabledItem("Sync Now", #selector(syncNow), health.isRunning))
        menu.addItem(enabledItem("Start outlineSync", #selector(startDaemon), !health.isRunning && daemonLabel != nil))
        // Stop also covers a starting or unresponsive daemon: livePid names any process the
        // system still reports, and a hung one can only be stopped, not synced.
        menu.addItem(enabledItem("Stop outlineSync", #selector(stopDaemon), health.livePid != nil))
        menu.addItem(.separator())
        let login = enabledItem("Start at Login", #selector(toggleAutostart), daemonLabel != nil)
        login.state = startsAtLogin ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        menu.addItem(item("Show Configuration…", #selector(showConfiguration)))
        menu.addItem(item("Quit Helper", #selector(quit)))
    }

    @objc private func showConfiguration() {
        if window == nil { window = makeWindow() }
        textView?.string = configurationText(at: paths.safeConfig)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func closeConfiguration() {
        window?.close()
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    @objc private func syncNow() {
        runDaemonAction("sync")
    }

    @objc private func startDaemon() {
        runDaemonAction("start")
    }

    @objc private func stopDaemon() {
        runDaemonAction("stop")
    }

    @objc private func toggleAutostart() {
        runDaemonAction(startsAtLogin ? "autostart-off" : "autostart-on")
    }

    private func runDaemonAction(_ action: String) {
        if let error = performAction(action, paths: paths, label: daemonLabel, uid: getuid()) {
            showError(error)
        }
    }

    private var startsAtLogin: Bool {
        guard let daemonLabel else { return false }
        return autostartEnabled(uid: getuid(), label: daemonLabel) ?? false
    }

    private func showError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "outlineSync"
        alert.informativeText = message
        alert.runModal()
    }

    // The app replaces the status file rather than rewriting it, so after every change the old
    // descriptor watches a file that is gone and a new watch must start on the file there now.
    private func watchStatusFile() {
        watcher?.cancel()
        watcher = nil
        let descriptor = open(paths.status, O_EVTONLY)
        guard descriptor >= 0 else {
            startPolling()
            return
        }
        poll?.cancel()
        poll = nil
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: descriptor, eventMask: [.write, .extend, .attrib, .rename, .delete], queue: .main)
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.statusFileChanged() }
        }
        source.setCancelHandler { close(descriptor) }
        source.resume()
        watcher = source
    }

    private func statusFileChanged() {
        // Replacing the file raises several events in a row; they are answered once.
        debounce?.cancel()
        let work = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.watchStatusFile() } }
        debounce = work
        DispatchQueue.main.asyncAfter(deadline: .now() + EVENT_DEBOUNCE_SECONDS, execute: work)
    }

    private func startPolling() {
        guard poll == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + MISSING_FILE_POLL_SECONDS, repeating: MISSING_FILE_POLL_SECONDS)
        timer.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.watchStatusFile() } }
        timer.resume()
        poll = timer
    }

    private func makeWindow() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 480),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false)
        window.title = "outlineSync configuration"
        window.isReleasedWhenClosed = false

        let text = NSTextView(frame: .zero)
        text.isEditable = false
        text.isSelectable = true
        text.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        text.textContainer?.widthTracksTextView = true
        text.isVerticallyResizable = true
        text.isHorizontallyResizable = false
        text.autoresizingMask = [.width]
        text.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        text.string = configurationText(at: paths.safeConfig)
        textView = text

        let scroll = NSScrollView(frame: .zero)
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .bezelBorder
        scroll.documentView = text

        let note = NSTextField(wrappingLabelWithString: "A copy of the configuration the app loaded, with its secrets masked. It is written when the app starts.")
        note.font = .systemFont(ofSize: 11)
        note.textColor = .secondaryLabelColor
        let close = NSButton(title: "Close", target: self, action: #selector(closeConfiguration))
        let footer = NSStackView(views: [note, close])
        footer.orientation = .horizontal
        footer.spacing = 8

        let stack = NSStackView(views: [scroll, footer])
        stack.orientation = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        if let content = window.contentView {
            content.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
                stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
                stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 12),
                stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -12),
            ])
        }
        stack.setContentHuggingPriority(.defaultLow, for: .vertical)
        window.center()
        return window
    }

    private func add(_ menu: NSMenu, _ title: String) {
        let entry = item(title, nil)
        entry.isEnabled = false
        menu.addItem(entry)
    }

    private func item(_ title: String, _ action: Selector?) -> NSMenuItem {
        return NSMenuItem(title: title, action: action, keyEquivalent: "")
    }

    private func enabledItem(_ title: String, _ action: Selector, _ enabled: Bool) -> NSMenuItem {
        let entry = item(title, action)
        entry.isEnabled = enabled
        return entry
    }
}

// Prints what the menu would show, one "key=value" line each, for a check from a script or a test.
func checkMode(_ paths: HelperPaths, label: String?) -> Int32 {
    let (health, status) = Health.read(paths)
    var lines = ["state=\(health.name)", "title=\(health.title)"]
    if let detail = health.detail { lines.append("detail=\(detail)") }
    lines.append("documents=\(status?.docs.map(String.init) ?? "none")")
    lines.append("collections=\(status?.collections.map(String.init) ?? "none")")
    lines.append("last_sync=\(status?.lastSync?.at ?? "never")")
    lines.append("log=\(status?.logFile ?? "")")
    let config: String
    switch configurationText(at: paths.safeConfig) {
    case let text where text.hasPrefix("There is no configuration"):
        config = "\(paths.safeConfig) missing"
    default:
        config = "\(paths.safeConfig) readable"
    }
    lines.append("config=\(config)")
    lines.append("daemon=\(label ?? "none")")
    if let label, let enabled = autostartEnabled(uid: getuid(), label: label) {
        lines.append("autostart=\(enabled ? "enabled" : "disabled")")
    } else {
        lines.append("autostart=unknown")
    }
    print(lines.joined(separator: "\n"))
    return 0
}

// The daemon controls by name: "sync" and "stop" signal the process the status file names,
// "start" hands the daemon agent to launchctl, and "autostart-on" and "autostart-off" change
// whether that agent starts at login.
func performAction(_ action: String, paths: HelperPaths, label: String?, uid: uid_t) -> String? {
    switch action {
    case "sync", "stop":
        guard let pid = Health.read(paths).health.livePid else { return "the daemon is not running" }
        return action == "sync" ? syncNow(pid: pid) : stopDaemon(pid: pid)
    case "start":
        guard let label else { return "no daemon agent label" }
        return startDaemon(uid: uid, label: label)
    case "autostart-on", "autostart-off":
        guard let label else { return "no daemon agent label" }
        return setAutostart(uid: uid, label: label, enabled: action == "autostart-on")
    default:
        return "unknown action"
    }
}

// Performs one daemon control headlessly, answering in a single result line.
func actionMode(_ action: String, paths: HelperPaths, label: String?) -> Int32 {
    if let error = performAction(action, paths: paths, label: label, uid: getuid()) {
        print("result=failed error=\(oneLine(error))")
        return 1
    }
    print("result=ok")
    return 0
}

func oneLine(_ message: String) -> String {
    let line = message.split(separator: "\n").first ?? message[...]
    return line.trimmingCharacters(in: .whitespacesAndNewlines)
}

let paths = HelperPaths.resolve()
let label = daemonAgentLabel()

if CommandLine.arguments.contains("--check") {
    exit(checkMode(paths, label: label))
}

if let index = CommandLine.arguments.firstIndex(of: "--action") {
    let action = index + 1 < CommandLine.arguments.count ? CommandLine.arguments[index + 1] : ""
    exit(actionMode(action, paths: paths, label: label))
}

let app = NSApplication.shared
let helper = MenuBarHelper(paths: paths, daemonLabel: label)
app.delegate = helper
// No Dock icon, and the helper never takes the focus away from what the person is doing.
app.setActivationPolicy(.accessory)
app.run()
