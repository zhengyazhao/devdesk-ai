import Foundation
import CFNetwork

/// The public manifest is only a hint. All executable bytes must pass the pinned
/// workflow policy and the bundle's version must match before replacement.
final class DesktopUpdate {
    struct Manifest: Decodable { let version: String; let bytes: Int? }
    enum Failure: Error { case invalid, verification, replacement, timeout, network }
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

    static func systemProxy(_ address: String) -> String? {
        // Finder launches usually have no shell proxy variables.
        if let settings = CFNetworkCopySystemProxySettings()?.takeRetainedValue(),
           let url = URL(string: address),
           let proxies = CFNetworkCopyProxiesForURL(url as CFURL, settings).takeRetainedValue() as? [[String: Any]],
           let proxy = proxies.first, let type = proxy[kCFProxyTypeKey as String] as? String,
           type == (kCFProxyTypeHTTPS as String) || type == (kCFProxyTypeHTTP as String),
           let host = proxy[kCFProxyHostNameKey as String] as? String,
           let port = proxy[kCFProxyPortNumberKey as String] as? Int, (1...65535).contains(port) {
            var endpoint = URLComponents()
            endpoint.scheme = "http"
            endpoint.host = host
            endpoint.port = port
            return endpoint.string
        }
        return nil
    }

    private func run(_ args: [String]) throws {
        guard let script = Bundle.main.path(forResource: "update", ofType: "sh") else { throw Failure.invalid }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/bash")
        p.arguments = [script] + args
        var env = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory()]
        // Only the transfer may use a configured proxy. The verifier still runs under env -i.
        for key in ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] {
            env[key] = ProcessInfo.processInfo.environment[key]
        }
        if env["https_proxy"] == nil, env["HTTPS_PROXY"] == nil {
            env["https_proxy"] = Self.systemProxy("https://github.com")
        }
        p.environment = env
        try p.run()
        p.waitUntilExit()
        if args.first != "stage" {
            if [28, 18].contains(p.terminationStatus) { throw Failure.timeout }
            if p.terminationStatus == 90 { throw Failure.verification }
            if p.terminationStatus != 0 { throw Failure.network }
        }
        guard p.terminationStatus == 0 else { throw Failure.verification }
    }

    func download(after current: String) throws -> Bool {
        try run(["check", directory.path])
        let data = try Data(contentsOf: directory.appendingPathComponent("update.json"))
        let manifest = try JSONDecoder().decode(Manifest.self, from: data)
        let value = manifest.version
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
