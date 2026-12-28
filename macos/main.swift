import AppKit
import Foundation
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var statusItem: NSStatusItem?
    private var window: NSWindow?
    private var webView: WKWebView?
    private var serverProcess: Process?
    private let serverURL = URL(string: "http://127.0.0.1:3847")!
    private let healthURL = URL(string: "http://127.0.0.1:3847/api/health")!

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupStatusBar()
        setupWindow()
        ensureServerAndLoad()
    }

    // 注册标准 macOS 菜单栏，修复 WKWebView 内 ⌘C / ⌘V / ⌘X / ⌘A / ⌘Z 失效
    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // 应用菜单
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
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

        let wv = WKWebView(frame: .zero, configuration: config)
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

    private func findNodeBinary() -> String {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.fnm/aliases/default/bin/node",
            "\(home)/.local/bin/node",
            "\(home)/.asdf/shims/node",
        ]
        // 兼容 nvm 安装的多个 Node 版本，优先选最新版本
        let nvmDir = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir) {
            for name in versions.sorted().reversed() {
                candidates.append("\(nvmDir)/\(name)/bin/node")
            }
        }
        // 兼容 fnm 版本目录
        let fnmDir = "\(home)/.fnm/node-versions"
        if let versions = try? fm.contentsOfDirectory(atPath: fnmDir) {
            for name in versions.sorted().reversed() {
                candidates.append("\(fnmDir)/\(name)/installation/bin/node")
            }
        }
        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        // 自动探测 ~/.local/node-*/bin/node
        let localDir = "\(home)/.local"
        if let entries = try? fm.contentsOfDirectory(atPath: localDir) {
            for name in entries.sorted().reversed() where name.hasPrefix("node-") {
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

    private func isServerHealthy(completion: @escaping (Bool) -> Void) {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            completion(code == 200)
        }.resume()
    }

    private func ensureServerAndLoad() {
        isServerHealthy { [weak self] healthy in
            guard let self = self else { return }
            if healthy {
                DispatchQueue.main.async {
                    let req = URLRequest(url: self.serverURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
                    self.webView?.load(req)
                }
                return
            }
            self.startLocalServer()
            self.pollUntilReady(attempts: 25)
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
              3. 确认本机 <code>3847</code> 端口未被其他程序占用。
            </div>
            <button onclick="window.location.href='http://127.0.0.1:3847'">重新连接</button>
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
            showStartupErrorPage(reason: "后台 Node.js 服务未能成功启动或响应超时（端口 3847）。")
            return
        }
        isServerHealthy { [weak self] ok in
            guard let self = self else { return }
            if ok {
                DispatchQueue.main.async {
                    let req = URLRequest(url: self.serverURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
                    self.webView?.load(req)
                }
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    self.pollUntilReady(attempts: attempts - 1)
                }
            }
        }
    }

    @objc private func showMainWindow() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func reloadWebView() {
        webView?.reloadFromOrigin()
    }

    @objc private func quitApp() {
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
        }
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
