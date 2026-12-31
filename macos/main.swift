import AppKit
import Foundation
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    private enum ServerHealth {
        case healthyMatching
        case staleDevDesk(pid: Int32, version: String)
        case foreignService
        case unreachable
    }

    private var statusItem: NSStatusItem?
    private var window: NSWindow?
    private var webView: WKWebView?
    private var serverProcess: Process?
    private var adoptedServerPid: Int32 = 0
    private lazy var serverPort: Int = Self.resolveConfiguredPort()
    private var serverURL: URL { URL(string: "http://127.0.0.1:\(serverPort)")! }
    private var healthURL: URL { URL(string: "http://127.0.0.1:\(serverPort)/api/health")! }
    private var update: DesktopUpdate?
    private var checking = false
    private var manualCheck = false
    private var lastUpdateState = ""
    private func reportUpdate(_ phase: String, _ message: String) {
        let payload: [String: Any] = ["phase": phase, "message": message]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8), json != lastUpdateState else { return }
        lastUpdateState = json
        NSLog("DevDesk 更新 %@", message)
        replayUpdate()
    }

    private func replayUpdate() {
        if !lastUpdateState.isEmpty {
            webView?.evaluateJavaScript("window.__devdeskUpdate?.(\(lastUpdateState))")
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { replayUpdate() }

    private var restart = false
    private var installing = false
    private var bundleVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "1.0.0"
    }

    private static func resolveConfiguredPort() -> Int {
        let env = ProcessInfo.processInfo.environment
        if let rawEnvPort = env["PORT"],
           let envPort = Int(rawEnvPort.trimmingCharacters(in: .whitespacesAndNewlines)),
           (1024...65535).contains(envPort) {
            return envPort
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let dataDir = (env["DEVDESK_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "\(home)/.devdesk-ai"
        let cfgPath = "\(dataDir)/config.json"
        if let data = try? Data(contentsOf: URL(fileURLWithPath: cfgPath)),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let rawPort = obj["port"] as? Int,
           (1024...65535).contains(rawPort) {
            return rawPort
        }
        return 3847
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupStatusBar()
        setupWindow()
        ensureServerAndLoad()
        checkUpdates(manual: false)
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            self?.checkIfDue()
        }
    }

    // 注册标准 macOS 菜单栏，修复 WKWebView 内 ⌘C / ⌘V / ⌘X / ⌘A / ⌘Z 失效
    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // 应用菜单
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        let updateMenuItem = NSMenuItem(title: "检查更新…", action: #selector(checkForUpdatesFromMenu), keyEquivalent: "")
        updateMenuItem.target = self
        appMenu.addItem(updateMenuItem)
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "隐藏 DevDesk AI", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = NSMenuItem(title: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthers)
        appMenu.addItem(NSMenuItem.separator())
        let quitMenuItem = NSMenuItem(title: "退出 DevDesk AI", action: #selector(quitApp), keyEquivalent: "q")
        quitMenuItem.target = self
        appMenu.addItem(quitMenuItem)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // 编辑菜单（绑定 responder chain，让 WKWebView 原生支持复制粘贴）
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // 窗口菜单
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        let reloadItem = NSMenuItem(title: "刷新界面", action: #selector(reloadWebView), keyEquivalent: "r")
        reloadItem.target = self
        windowMenu.addItem(reloadItem)
        windowMenu.addItem(NSMenuItem.separator())
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
        } else if adoptedServerPid > 1 {
            _ = kill(adoptedServerPid, SIGTERM)
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    private func setupStatusBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "DD"
        item.button?.font = NSFont.systemFont(ofSize: 12, weight: .bold)

        let menu = NSMenu()
        let openItem = NSMenuItem(title: "打开 DevDesk AI", action: #selector(showMainWindow), keyEquivalent: "o")
        openItem.target = self
        menu.addItem(openItem)

        let checkUpdateItem = NSMenuItem(title: "检查更新…", action: #selector(checkForUpdatesFromMenu), keyEquivalent: "")
        checkUpdateItem.target = self
        menu.addItem(checkUpdateItem)

        let reloadItem = NSMenuItem(title: "刷新界面", action: #selector(reloadWebView), keyEquivalent: "r")
        reloadItem.target = self
        menu.addItem(reloadItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(title: "退出 DevDesk AI", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
        statusItem = item
    }

    private func setupWindow() {
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        config.userContentController.add(self, name: "checkForUpdates")
        let wv = WKWebView(frame: .zero, configuration: config)
        wv.uiDelegate = self
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1220, height: 780),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "DevDesk AI"
        win.minSize = NSSize(width: 960, height: 620)
        win.contentView = wv
        win.center()
        win.delegate = self
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        self.webView = wv
        self.window = win
    }

    // 提取版本目录名（如 v22.14.0 / node-v20.18.0-darwin-arm64）的主版本号并过滤 >= 20
    private func isModernNodeVersionName(_ name: String) -> Bool {
        let pattern = #"(?:^|node-)v?(\d+)\."#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)),
              let range = Range(match.range(at: 1), in: name),
              let major = Int(name[range]) else {
            return false
        }
        return major >= 20
    }

    private func sortVersionNamesDescending(_ names: [String]) -> [String] {
        names
            .filter { isModernNodeVersionName($0) }
            .sorted { $0.localizedStandardCompare($1) == .orderedDescending }
    }

    private func findNodeBinary() -> String {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var candidates = [
            "/opt/homebrew/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.fnm/aliases/default/bin/node",
        ]
        // 兼容 nvm 安装的多个 Node 版本，按自然数值排序优先选最新 >= 20 版本（避免 v9 > v22 字典序反转）
        let nvmDir = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir) {
            for name in sortVersionNamesDescending(versions) {
                candidates.append("\(nvmDir)/\(name)/bin/node")
            }
        }
        // 兼容 fnm 版本目录
        let fnmDir = "\(home)/.fnm/node-versions"
        if let versions = try? fm.contentsOfDirectory(atPath: fnmDir) {
            for name in sortVersionNamesDescending(versions) {
                candidates.append("\(fnmDir)/\(name)/installation/bin/node")
            }
        }
        candidates.append(contentsOf: [
            "/usr/local/bin/node",
            "\(home)/.local/bin/node",
            "\(home)/.asdf/shims/node",
        ])
        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        // 自动探测 ~/.local/node-*/bin/node
        let localDir = "\(home)/.local"
        if let entries = try? fm.contentsOfDirectory(atPath: localDir) {
            for name in sortVersionNamesDescending(entries.filter { $0.hasPrefix("node-") }) {
                let candidate = "\(localDir)/\(name)/bin/node"
                if fm.isExecutableFile(atPath: candidate) {
                    return candidate
                }
            }
        }
        return "/usr/bin/env"
    }

    private func findServerScript() -> String? {
        if let resPath = Bundle.main.resourcePath {
            let bundled = (resPath as NSString).appendingPathComponent("server/index.mjs")
            if FileManager.default.fileExists(atPath: bundled) { return bundled }
        }
        let sibling = Bundle.main.bundleURL
            .deletingLastPathComponent()
            .appendingPathComponent("server/index.mjs")
            .path
        if FileManager.default.fileExists(atPath: sibling) { return sibling }
        let cwdPath = (FileManager.default.currentDirectoryPath as NSString).appendingPathComponent("server/index.mjs")
        if FileManager.default.fileExists(atPath: cwdPath) { return cwdPath }
        return nil
    }

    private func checkServerHealth(completion: @escaping (ServerHealth) -> Void) {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            if err != nil {
                completion(.unreachable)
                return
            }
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            guard code == 200,
                  let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  (obj["ok"] as? Bool) == true,
                  let port = obj["port"] as? Int,
                  port == self.serverPort,
                  let pid = obj["pid"] as? Int else {
                completion(code > 0 ? .foreignService : .unreachable)
                return
            }
            let runningVer = (obj["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if runningVer == self.bundleVersion {
                if self.serverProcess == nil && pid > 1 {
                    self.adoptedServerPid = Int32(pid)
                }
                completion(.healthyMatching)
            } else {
                completion(.staleDevDesk(pid: Int32(pid), version: runningVer))
            }
        }.resume()
    }

    private func ensureServerAndLoad() {
        checkServerHealth { [weak self] status in
            guard let self = self else { return }
            switch status {
            case .healthyMatching:
                DispatchQueue.main.async {
                    let req = URLRequest(url: self.serverURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
                    self.webView?.load(req)
                }
            case .staleDevDesk(let oldPid, _):
                // 升级新 .app 后检测到同用户旧版本孤儿后端进程：平滑通知旧进程退出并轮询确认端口释放后再拉起新服务
                if oldPid > 1 {
                    _ = kill(oldPid, SIGTERM)
                }
                self.waitForPidExitAndStart(pid: oldPid, remainingChecks: 20)
            case .foreignService:
                self.showStartupErrorPage(reason: "本地端口 \(self.serverPort) 已被其他非 DevDesk AI 程序占用，请释放该端口或在 ~/.devdesk-ai/config.json 中修改 port。")
            case .unreachable:
                self.startLocalServer()
                self.pollUntilReady(attempts: 25)
            }
        }
    }

    private func waitForPidExitAndStart(pid: Int32, remainingChecks: Int) {
        if pid <= 1 || kill(pid, 0) != 0 || remainingChecks <= 0 {
            if pid > 1 && kill(pid, 0) == 0 {
                _ = kill(pid, SIGKILL)
            }
            self.startLocalServer()
            self.pollUntilReady(attempts: 25)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            self?.waitForPidExitAndStart(pid: pid, remainingChecks: remainingChecks - 1)
        }
    }

    private func startLocalServer() {
        guard let script = findServerScript() else { return }
        let node = findNodeBinary()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: node)
        proc.arguments = node.hasSuffix("/env") ? ["node", script] : [script]
        var env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let extraPaths = [
            "\(home)/.local/bin",
            "\(home)/.npm-global/bin",
            "\(home)/.volta/bin",
            "\(home)/.fnm/aliases/default/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
        ].joined(separator: ":")
        env["PATH"] = "\(extraPaths):\(env["PATH"] ?? "/usr/bin:/bin")"
        env["DEVDESK_CODEX_PROXY"] = DesktopUpdate.systemProxy("https://chatgpt.com")
        proc.environment = env
        proc.currentDirectoryURL = URL(fileURLWithPath: (script as NSString).deletingLastPathComponent).deletingLastPathComponent()
        do {
            try proc.run()
            serverProcess = proc
        } catch {
            NSLog("启动本地服务失败: \(error)")
        }
    }

    private func showStartupErrorPage(reason: String) {
        let escaped = reason
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
          <meta charset="utf-8" />
          <title>DevDesk AI 启动失败</title>
          <style>
            body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; height: 100vh; }
            .card { max-width: 520px; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px 32px; box-shadow: 0 4px 20px rgba(15,23,42,0.06); }
            h1 { margin: 0 0 10px; font-size: 18px; }
            p { margin: 0 0 12px; font-size: 13.5px; line-height: 1.6; color: #475569; }
            code { background: #f1f5f9; padding: 2px 6px; border-radius: 5px; font-size: 12.5px; }
            .tip { background: #f8fafc; border-radius: 8px; padding: 12px 14px; font-size: 12.5px; color: #334155; line-height: 1.7; margin: 14px 0 18px; }
            button { background: #4f46e5; color: #fff; border: none; border-radius: 8px; padding: 9px 18px; font-size: 13px; font-weight: 600; cursor: pointer; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>未能连接本地 DevDesk AI 服务</h1>
            <p>\(escaped)</p>
            <div class="tip">
              请按以下步骤排查：<br/>
              1. 确认本机已安装 <strong>Node.js 20+</strong>（终端执行 <code>node -v</code> 检查）；<br/>
              2. 若未安装，可用 Homebrew 安装：<code>brew install node</code>；<br/>
              更新后无法启动时，可从 ~/Library/Application Support/DevDesk AI/Recovery 恢复上个版本。<br/>
              3. 确认本机 <code>\(serverPort)</code> 端口未被其他程序占用。
            </div>
            <button onclick="window.location.href='http://127.0.0.1:\(serverPort)'">重新连接</button>
          </div>
        </body>
        </html>
        """
        DispatchQueue.main.async {
            self.webView?.loadHTMLString(html, baseURL: nil)
        }
    }

    private func pollUntilReady(attempts: Int) {
        guard attempts > 0 else {
            showStartupErrorPage(reason: "后台 Node.js 服务未能成功启动或响应超时（端口 \(serverPort)）。")
            return
        }
        checkServerHealth() { [weak self] status in
            guard let self = self else { return }
            switch status {
            case .healthyMatching:
                DispatchQueue.main.async {
                    let req = URLRequest(url: self.serverURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
                    self.webView?.load(req)
                }
            case .foreignService:
                self.showStartupErrorPage(reason: "本地端口 \(self.serverPort) 已被其他程序占用，无法绑定服务。")
            case .staleDevDesk, .unreachable:
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    self.pollUntilReady(attempts: attempts - 1)
                }
            }
        }
    }

    private func isInternalServerURL(_ url: URL?) -> Bool {
        guard let url = url,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return false
        }
        let host = url.host?.lowercased() ?? ""
        let effectivePort = url.port ?? (scheme == "https" ? 443 : 80)
        return (host == "127.0.0.1" || host == "localhost") && effectivePort == serverPort
    }

    // 拦截新窗口与非当前工作台实例的外部链接（如打开 PR、Azure 工单、外部文档），安全交由系统默认浏览器打开
    private func openExternalWebURLIfSafe(_ url: URL?) -> Bool {
        guard let url = url,
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            return false
        }
        if isInternalServerURL(url) {
            return false
        }
        NSWorkspace.shared.open(url)
        return true
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        _ = openExternalWebURLIfSafe(navigationAction.request.url)
        return nil
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let reqURL = navigationAction.request.url
        if reqURL?.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }
        if navigationAction.targetFrame == nil, openExternalWebURLIfSafe(reqURL) {
            decisionHandler(.cancel)
            return
        }
        if (navigationAction.navigationType == .linkActivated || navigationAction.targetFrame?.isMainFrame == true),
           !isInternalServerURL(reqURL),
           openExternalWebURLIfSafe(reqURL) {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    @objc private func showMainWindow() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "checkForUpdates", message.frameInfo.isMainFrame,
              isInternalServerURL(message.frameInfo.request.url) else { return }
        checkForUpdatesFromMenu()
    }

    @objc private func checkForUpdatesFromMenu() {
        showMainWindow()
        checkUpdates(manual: true)
    }

    private var nextCheck = Date.distantFuture
    private var retryDelay: TimeInterval = 60
    private var lastCheck = Date.distantPast

    func applicationDidBecomeActive(_ notification: Notification) {
        if lastCheck != .distantPast && Date().timeIntervalSince(lastCheck) >= 900 {
            checkUpdates(manual: false)
        }
    }

    private func checkIfDue() {
        if Date() >= nextCheck { checkUpdates(manual: false) }
    }

    private func checkUpdates(manual: Bool) {
        if installing || waitingForIdle { return }
        if manual, let update = update {
            replayUpdate()
            promptWhenIdle(update)
            return
        }
        if !manual && window?.attachedSheet != nil { return }
        if checking {
            if manual { manualCheck = true; reportUpdate("check", "检查中…"); replayUpdate() }
            return
        }
        checking = true
        manualCheck = manual
        if manual { reportUpdate("check", "检查中…") }
        lastCheck = Date()
        let current = update?.version ?? bundleVersion
        DispatchQueue.global(qos: .utility).async {
            let result = Result<DesktopUpdate?, Error> {
                let candidate = try DesktopUpdate()
                let found = try candidate.download(after: current)
                return found ? candidate : nil
            }
            DispatchQueue.main.async {
                self.checking = false
                if self.installing { return }
                if case .failure = result {
                    self.nextCheck = Date().addingTimeInterval(self.retryDelay)
                    self.retryDelay = min(1800, self.retryDelay * 2)
                } else {
                    self.nextCheck = Date().addingTimeInterval(3600)
                    self.retryDelay = 60
                }
                if self.update != nil && (self.waitingForIdle || self.window?.attachedSheet != nil) { return }
                switch result {
                case .success(let candidate?):
                    self.update = candidate
                    self.promptWhenIdle(candidate)
                case .success(nil):
                    if self.update != nil { return }
                    self.reportUpdate(self.manualCheck ? "latest" : "idle", "当前已是最新版本 v\(current)")
                case .failure(let error):
                    if self.update != nil { return }
                    let message: String
                    switch error {
                    case DesktopUpdate.Failure.timeout: message = "下载超时或中断，请检查网络后重试"
                    case DesktopUpdate.Failure.network: message = "无法获取更新文件，请检查网络连接或磁盘空间"
                    case DesktopUpdate.Failure.verification: message = "构建证明验证失败，已保留原版本"
                    default: message = "版本信息无效，已保留原版本"
                    }
                    self.reportUpdate(self.manualCheck ? "error" : "idle", message)
                }
            }
        }
    }

    private var waitingForIdle = false
    private func promptWhenIdle(_ candidate: DesktopUpdate) {
        guard !waitingForIdle, !installing, update === candidate else { return }
        waitingForIdle = true
        var request = URLRequest(url: healthURL)
        request.timeoutInterval = 3
        request.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            let health = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let idle = health?["busy"] as? Bool == false && health?["ok"] as? Bool == true
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard self.update === candidate, !self.installing else { self.waitingForIdle = false; return }
                if idle && self.window != nil && self.window?.attachedSheet == nil {
                    self.waitingForIdle = false
                    self.promptToInstall(candidate)
                } else {
                    self.reportUpdate("waiting", "等待任务结束后更新")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
                        self.waitingForIdle = false
                        self.promptWhenIdle(candidate)
                    }
                }
            }
        }.resume()
    }

    private func promptToInstall(_ candidate: DesktopUpdate) {
        guard let window = window, window.attachedSheet == nil else { return }
        reportUpdate("ready", "重启并更新")
        let alert = NSAlert()
        alert.messageText = "DevDesk AI v\(candidate.version) 已准备就绪"
        alert.informativeText = "请先保存编辑内容。选择稍后，将在下次正常退出时安装。"
        alert.addButton(withTitle: "重启并更新")
        alert.addButton(withTitle: "稍后")
        alert.beginSheetModal(for: window) { response in
            if response == .alertFirstButtonReturn {
                self.beginInstallation(restart: true)
            }
        }
    }

    private func cancelUpdate(_ message: String) {
        reportUpdate("error", message)
        restart = false
        window?.ignoresMouseEvents = false
        webView?.isHidden = false
        window?.title = "DevDesk AI"
        installing = false
        showMainWindow()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard update != nil else { return .terminateNow }
        beginInstallation(restart: false)
        return .terminateCancel
    }

    // Never enter NSApplication's nested termination loop from a sheet callback.
    private func beginInstallation(restart: Bool) {
        guard !installing else { return }
        installing = true
        self.restart = restart
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript("Boolean(window.__devdeskHasEdits?.())") { value, error in
                if error != nil || value as? Bool != false {
                    let alert = NSAlert()
                    alert.messageText = "可能有未保存的内容，仍要退出并更新吗？"
                    alert.addButton(withTitle: "返回检查")
                    alert.addButton(withTitle: "继续更新")
                    if alert.runModal() != .alertSecondButtonReturn {
                        self.restart = false
                        self.installing = false
                        return
                    }
                }
                self.prepareForUpdate()
            }
        }
    }

    private func prepareForUpdate() {
        guard let update = update else { cancelUpdate("更新已失效，请重新检查。"); return }
        if adoptedServerPid > 1 {
            cancelUpdate("请先退出正在共享本地服务的其他实例，再重试。")
            return
        }
        window?.ignoresMouseEvents = true
        webView?.isHidden = true
        window?.title = "正在验证并安装更新…"
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try update.stage()
                DispatchQueue.main.async { self.stopForUpdate() }
            } catch DesktopUpdate.Failure.replacement {
                DispatchQueue.main.async {
                    self.update = nil
                    self.cancelUpdate("请先将应用移至可写的应用程序目录，退出 DMG 后再启动。")
                }
            } catch {
                DispatchQueue.main.async {
                    self.update = nil
                    self.cancelUpdate("安装准备失败，已保留当前版本。请确认应用已移至可写的应用程序目录，且磁盘空间充足。")
                }
            }
        }
    }

    private func stopForUpdate() {
        guard let process = serverProcess, process.isRunning else { finishUpdate(); return }
        guard kill(process.processIdentifier, SIGUSR2) == 0 else {
            cancelUpdate("无法通知本地服务安全退出。")
            return
        }
        waitForShutdown(process, attempts: 30)
    }

    private func finishUpdate() {
        guard let update = update else { return }
        do {
            try update.swap()
        } catch {
            ensureServerAndLoad()
            cancelUpdate("应用替换失败，已保留当前版本。")
            return
        }
        if !restart {
            update.cleanup()
            self.update = nil
            NSApp.terminate(nil)
            return
        }
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: config) { app, _ in
            DispatchQueue.main.async {
                if app == nil {
                    do {
                        try update.swap()
                        self.ensureServerAndLoad()
                        self.cancelUpdate("新版无法启动，已恢复原版本。")
                    } catch {
                        self.cancelUpdate("无法启动，请从 ~/Library/Application Support/DevDesk AI/Recovery 恢复旧版。")
                    }
                } else {
                    update.cleanup()
                    self.update = nil
                    NSApp.terminate(nil)
                }
            }
        }
    }

    private func waitForShutdown(_ process: Process, attempts: Int) {
        if !process.isRunning {
            finishUpdate()
        } else if attempts == 0 {
            cancelUpdate("本地服务仍在运行。请等待 AI 任务和排队任务完成后，再从菜单检查更新。")
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                self.waitForShutdown(process, attempts: attempts - 1)
            }
        }
    }

    @objc private func reloadWebView() {
        webView?.reloadFromOrigin()
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
