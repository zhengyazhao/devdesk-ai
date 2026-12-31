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

    private func run(_ args: [String], poll: (() -> Void)? = nil) throws {
        guard let script = Bundle.main.path(forResource: "update", ofType: "sh") else { throw Failure.invalid }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/bash")
        p.arguments = [script] + args
        var env = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory()]
        // Only the transfer may use a configured proxy. The verifier still runs under env -i.
        for key in ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] {
            env[key] = ProcessInfo.processInfo.environment[key]
        }
        // Finder launches usually have no shell proxy variables.
        if env["https_proxy"] == nil, env["HTTPS_PROXY"] == nil,
           let settings = CFNetworkCopySystemProxySettings()?.takeRetainedValue(),
           let url = URL(string: "https://github.com"),
           let proxies = CFNetworkCopyProxiesForURL(url as CFURL, settings).takeRetainedValue() as? [[String: Any]],
           let proxy = proxies.first, let type = proxy[kCFProxyTypeKey as String] as? String,
           type == (kCFProxyTypeHTTPS as String) || type == (kCFProxyTypeHTTP as String),
           let host = proxy[kCFProxyHostNameKey as String] as? String,
           let port = proxy[kCFProxyPortNumberKey as String] as? Int, (1...65535).contains(port) {
            var endpoint = URLComponents()
            endpoint.scheme = "http"
            endpoint.host = host
            endpoint.port = port
            env["https_proxy"] = endpoint.string
        }
        p.environment = env
        try p.run()
        if let poll = poll {
            while p.isRunning {
                poll()
                Thread.sleep(forTimeInterval: 0.35)
            }
            poll()
        }
        p.waitUntilExit()
        if args.first != "stage" {
            if [28, 18].contains(p.terminationStatus) { throw Failure.timeout }
            if p.terminationStatus == 90 { throw Failure.verification }
            if p.terminationStatus != 0 { throw Failure.network }
        }
        guard p.terminationStatus == 0 else { throw Failure.verification }
    }

    func download(after current: String, progress: @escaping (String, String, Int, Int) -> Void) throws -> Bool {
        try run(["check", directory.path])
        let data = try Data(contentsOf: directory.appendingPathComponent("update.json"))
        let manifest = try JSONDecoder().decode(Manifest.self, from: data)
        let value = manifest.version
        guard value.range(of: #"^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z"#, options: .regularExpression) != nil
        else { throw Failure.invalid }
        guard value.compare(current, options: .numeric) == .orderedDescending else { return false }
        let dmg = directory.appendingPathComponent("DevDesk-AI-\(value).dmg")
        let marker = directory.appendingPathComponent("verifying")
        let size = manifest.bytes ?? 0
        try run(["download", value, directory.path]) {
            let attributes = try? FileManager.default.attributesOfItem(atPath: dmg.path)
            let count = (attributes?[.size] as? NSNumber)?.intValue ?? 0
            progress(FileManager.default.fileExists(atPath: marker.path) ? "verify" : "download", value, count, size)
        }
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
