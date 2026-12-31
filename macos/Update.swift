import Foundation

/// The public manifest is only a hint. All executable bytes must pass the pinned
/// workflow policy and the bundle's version must match before replacement.
final class DesktopUpdate {
    struct Manifest: Decodable { let version: String }
    enum Failure: Error { case unavailable, invalid, verification, replacement }
    let directory: URL
    private(set) var version = ""
    private var staging: URL?
    private var candidate: URL? { staging?.appendingPathComponent("DevDesk AI.app") }

    init() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
    }

    deinit { cleanup() }

    func cleanup() {
        try? FileManager.default.removeItem(at: directory)
        if let staging = staging { try? FileManager.default.removeItem(at: staging) }
    }

    private func run(_ args: [String]) throws {
        guard let script = Bundle.main.path(forResource: "update", ofType: "sh") else { throw Failure.invalid }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/bash")
        p.arguments = [script] + args
        p.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory()]
        try p.run()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else { throw Failure.verification }
    }

    func download(after current: String) throws -> Bool {
        do { try run(["check", directory.path]) } catch { throw Failure.unavailable }
        let data = try Data(contentsOf: directory.appendingPathComponent("update.json"))
        let value = try JSONDecoder().decode(Manifest.self, from: data).version
        guard value.range(of: #"^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z"#, options: .regularExpression) != nil
        else { throw Failure.invalid }
        guard value.compare(current, options: .numeric) == .orderedDescending else { return false }
        try run(["download", value, directory.path])
        version = value
        return true
    }

    func stage() throws {
        let fm = FileManager.default
        let app = Bundle.main.bundleURL
        guard fm.isWritableFile(atPath: app.deletingLastPathComponent().path),
              !app.path.hasPrefix("/Volumes/"), !app.path.contains("/AppTranslocation/") else {
            throw Failure.replacement
        }
        if let old = staging { try? fm.removeItem(at: old) }
        staging = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask,
                             appropriateFor: app, create: true)
        guard let next = candidate else { throw Failure.replacement }
        try run(["stage", version, directory.path, next.path])
        // Keep a recovery copy even after a successful launch.
        let dir = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask,
                             appropriateFor: nil, create: true)
            .appendingPathComponent("DevDesk AI/Recovery")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let backup = dir.appendingPathComponent("DevDesk AI.app")
        let temp = dir.appendingPathComponent(UUID().uuidString + ".app")
        defer { try? fm.removeItem(at: temp) }
        try fm.copyItem(at: app, to: temp)
        if fm.fileExists(atPath: backup.path) {
            _ = try fm.replaceItemAt(backup, withItemAt: temp)
        } else {
            try fm.moveItem(at: temp, to: backup)
        }
    }

    // Both directories are on the same volume. A failed swap leaves the running
    // application intact. A second swap restores it if Launch Services refuses.
    func swap() throws {
        guard let next = candidate,
              renamex_np(Bundle.main.bundleURL.path, next.path, UInt32(RENAME_SWAP)) == 0
        else { throw Failure.replacement }
    }
}
