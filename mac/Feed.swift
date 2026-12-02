// Feed.app: the Feed web app (http://localhost:5173) on the left, a built-in browser on the right.
// Build with scripts/make-app.sh. The page talks to us through window.webkit.messageHandlers.feed:
//   {type:"open", id, url, title, saved}  -> show the article in the right panel
//   {type:"saved", id, saved}             -> keep the panel's star in step
//   {type:"retry"}                        -> reload after the "service not running" page
// and we call window.feed.toggleSave(id) / window.feed.closed() back.
import Cocoa
import WebKit

let feedURL = URL(string: "http://localhost:5173/")!

func isFeed(_ url: URL?) -> Bool {
    guard let url else { return false }
    if ["about", "data"].contains(url.scheme) { return true }
    return ["localhost", "127.0.0.1"].contains(url.host ?? "") && url.port == 5173
}

func jsString(_ s: String) -> String {
    let data = try! JSONEncoder().encode(s)
    return String(data: data, encoding: .utf8)!
}

func symbolButton(_ symbol: String, _ label: String, _ target: AnyObject, _ action: Selector) -> NSButton {
    let b = NSButton(image: NSImage(systemSymbolName: symbol, accessibilityDescription: label)!, target: target, action: action)
    b.bezelStyle = .texturedRounded
    b.isBordered = false
    b.toolTip = label
    b.setAccessibilityLabel(label)
    b.widthAnchor.constraint(equalToConstant: 28).isActive = true
    return b
}

/// Script message handlers are retained strongly by WebKit; this breaks the cycle.
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}

// MARK: - Right-hand browser panel

@MainActor
final class BrowserController: NSViewController, WKNavigationDelegate, WKUIDelegate, NSTextFieldDelegate {
    let webView: WKWebView
    let address = NSTextField()
    private var observers: [NSKeyValueObservation] = []
    private(set) var storyId: String?
    var onToggleSave: ((String) -> Void)?
    var onClose: (() -> Void)?

    init() {
        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "Version/18.0 Safari/605.1.15" // sites serve their normal page
        webView = WKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)
        webView.isInspectable = true
        webView.allowsBackForwardNavigationGestures = true
    }
    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        let backB = symbolButton("chevron.left", "Back", self, #selector(goBack))
        let fwdB = symbolButton("chevron.right", "Forward", self, #selector(goForward))
        let reloadB = symbolButton("arrow.clockwise", "Reload", self, #selector(reloadOrStop))
        let starB = symbolButton("star", "Save to Feed", self, #selector(toggleSave))
        let closeB = symbolButton("xmark", "Close (Esc)", self, #selector(closePanel))
        backB.isEnabled = false; fwdB.isEnabled = false
        address.placeholderString = "Search or enter address"
        address.bezelStyle = .roundedBezel
        address.lineBreakMode = .byTruncatingTail
        address.cell?.isScrollable = true
        address.target = self
        address.action = #selector(addressEntered)
        address.setAccessibilityLabel("Address")

        let bar = NSStackView(views: [backB, fwdB, reloadB, address, starB, closeB])
        bar.orientation = .horizontal
        bar.spacing = 4
        bar.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
        address.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let line = NSBox(); line.boxType = .separator
        let root = NSView()
        for v in [bar, line, webView] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(v) }
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: root.topAnchor),
            bar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            line.topAnchor.constraint(equalTo: bar.bottomAnchor),
            line.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            line.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            webView.topAnchor.constraint(equalTo: line.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
        view = root

        buttons = (backB, fwdB, reloadB, starB)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        observers = [
            webView.observe(\.canGoBack) { [weak self] w, _ in MainActor.assumeIsolated { self?.buttons.back.isEnabled = w.canGoBack } },
            webView.observe(\.canGoForward) { [weak self] w, _ in MainActor.assumeIsolated { self?.buttons.forward.isEnabled = w.canGoForward } },
            webView.observe(\.isLoading) { [weak self] w, _ in MainActor.assumeIsolated {
                self?.buttons.reload.image = NSImage(systemSymbolName: w.isLoading ? "xmark.circle" : "arrow.clockwise", accessibilityDescription: w.isLoading ? "Stop" : "Reload")
            } },
            webView.observe(\.url) { [weak self] w, _ in MainActor.assumeIsolated { self?.showAddress(w.url) } },
        ]
        setSaved(nil)
    }

    private var buttons: (back: NSButton, forward: NSButton, reload: NSButton, star: NSButton)!

    func open(_ url: URL, storyId: String?, saved: Bool?) {
        _ = view
        self.storyId = storyId
        setSaved(storyId == nil ? nil : saved)
        webView.load(URLRequest(url: url))
    }

    /// nil = nothing to save (typed address, release page): star disabled.
    func setSaved(_ saved: Bool?) {
        guard let star = buttons?.star else { return }
        star.isEnabled = saved != nil
        star.image = NSImage(systemSymbolName: saved == true ? "star.fill" : "star", accessibilityDescription: saved == true ? "Saved" : "Save to Feed")
        star.contentTintColor = saved == true ? .systemYellow : nil
        star.toolTip = saved == true ? "Remove from Saved" : "Save to Feed"
    }

    private func showAddress(_ url: URL?) {
        if address.currentEditor() != nil { return } // don't fight the user's typing
        address.stringValue = url?.absoluteString == "about:blank" ? "" : (url?.absoluteString ?? "")
    }

    @objc func focusAddress() { view.window?.makeFirstResponder(address) }
    @objc private func goBack() { webView.goBack() }
    @objc private func goForward() { webView.goForward() }
    @objc private func reloadOrStop() { if webView.isLoading { webView.stopLoading() } else { webView.reload() } }
    @objc private func toggleSave() { if let id = storyId { onToggleSave?(id) } }
    @objc func closePanel() { onClose?() }

    @objc private func addressEntered() {
        let text = address.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let url: URL?
        if let u = URL(string: text), ["http", "https"].contains(u.scheme?.lowercased()) {
            url = u
        } else if !text.contains(" "), text.contains("."), let u = URL(string: "https://\(text)") {
            url = u
        } else {
            var c = URLComponents(string: "https://duckduckgo.com/")!
            c.queryItems = [URLQueryItem(name: "q", value: text)]
            url = c.url
        }
        guard let url else { return }
        storyId = nil
        setSaved(nil)
        webView.load(URLRequest(url: url))
        view.window?.makeFirstResponder(webView)
    }

    // Links that want a new window (target=_blank, window.open) stay in this panel.
    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { w.load(URLRequest(url: url)) }
        return nil
    }

    // mailto:, tel:, app links etc. go to the system.
    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, let scheme = url.scheme?.lowercased(),
           !["http", "https", "about", "blob", "data"].contains(scheme) {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

// MARK: - Window content: feed | browser

@MainActor
final class FeedController: NSSplitViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let feedView: WKWebView
    let browser = BrowserController()
    private var browserItem: NSSplitViewItem!
    private var escMonitor: Any?

    init() {
        let config = WKWebViewConfiguration()
        feedView = WKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)
        config.userContentController.add(WeakHandler(self), name: "feed")
        feedView.isInspectable = true
        feedView.navigationDelegate = self
        feedView.uiDelegate = self
    }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        splitView.isVertical = true
        splitView.dividerStyle = .thin
        splitView.autosaveName = "FeedSplit"

        let feedVC = NSViewController()
        feedVC.view = feedView
        let feedItem = NSSplitViewItem(viewController: feedVC)
        feedItem.minimumThickness = 340
        feedItem.holdingPriority = .defaultLow + 1 // feed keeps its width when the window resizes
        browserItem = NSSplitViewItem(viewController: browser)
        browserItem.minimumThickness = 420
        browserItem.canCollapse = true
        addSplitViewItem(feedItem)
        addSplitViewItem(browserItem)
        browserItem.isCollapsed = true

        browser.onToggleSave = { [weak self] id in self?.toggleSave(id) }
        browser.onClose = { [weak self] in self?.closePanel() }
        loadBlocklist()
        feedView.load(URLRequest(url: feedURL))

        // Esc closes the panel (unless the address bar is being edited).
        escMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, event.keyCode == 53, !self.browserItem.isCollapsed,
                  self.browser.address.currentEditor() == nil else { return event }
            self.closePanel()
            return nil
        }
    }

    private func loadBlocklist() {
        guard let file = Bundle.main.url(forResource: "blocklist", withExtension: "json"),
              let rules = try? String(contentsOf: file, encoding: .utf8) else { return }
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "feed-blocklist", encodedContentRuleList: rules) { [weak self] list, error in
            MainActor.assumeIsolated {
                if let list { self?.browser.webView.configuration.userContentController.add(list) }
                if let error { NSLog("Feed: blocklist failed to compile: \(error)") }
            }
        }
    }

    // MARK: panel

    func showArticle(_ url: URL, storyId: String?, saved: Bool?) {
        browser.open(url, storyId: storyId, saved: saved)
        if browserItem.isCollapsed {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.2
                browserItem.animator().isCollapsed = false
            }
        }
    }

    @objc func closePanel() {
        guard !browserItem.isCollapsed else { return }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.2
            browserItem.animator().isCollapsed = true
        }
        browser.webView.load(URLRequest(url: URL(string: "about:blank")!)) // stop audio/video
        feedView.evaluateJavaScript("window.feed && window.feed.closed()")
    }

    @objc func focusAddress() {
        if browserItem.isCollapsed { showArticle(URL(string: "about:blank")!, storyId: nil, saved: nil) }
        browser.focusAddress()
    }

    @objc func reloadFeed() { feedView.load(URLRequest(url: feedURL)) }

    private func toggleSave(_ id: String) {
        feedView.evaluateJavaScript("window.feed.toggleSave(\(jsString(id)))") { [weak self] result, _ in
            MainActor.assumeIsolated {
                if let saved = result as? Bool, self?.browser.storyId == id { self?.browser.setSaved(saved) }
            }
        }
    }

    // MARK: messages from the page

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard isFeed(m.frameInfo.request.url) || m.frameInfo.securityOrigin.host == "localhost" || m.frameInfo.securityOrigin.host == "127.0.0.1",
              let body = m.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "open":
            guard let s = body["url"] as? String, let url = URL(string: s), ["http", "https"].contains(url.scheme?.lowercased()) else { return }
            showArticle(url, storyId: body["id"] as? String, saved: body["saved"] as? Bool)
        case "saved":
            if let id = body["id"] as? String, id == browser.storyId { browser.setSaved(body["saved"] as? Bool) }
        case "retry":
            reloadFeed()
        default:
            break
        }
    }

    // MARK: feed view navigation

    // Anything that would take the feed pane away from localhost opens in the panel instead.
    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, action.targetFrame?.isMainFrame != false, !isFeed(url) else {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if ["http", "https"].contains(url.scheme?.lowercased()) { showArticle(url, storyId: nil, saved: nil) }
        else { NSWorkspace.shared.open(url) }
    }

    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, ["http", "https"].contains(url.scheme?.lowercased()) { showArticle(url, storyId: nil, saved: nil) }
        return nil
    }

    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError error: Error) {
        let html = """
        <!doctype html><meta charset="utf-8"><style>
        body{font:15px -apple-system;display:grid;place-items:center;height:90vh;margin:0;color:#888;background:Canvas}
        div{text-align:center;max-width:340px} h2{color:CanvasText} code{font-size:13px}
        button{font:inherit;padding:8px 16px;border-radius:8px;border:0;background:#e5484d;color:#fff;cursor:pointer}
        </style><div><h2>My News isn't running</h2>
        <p>The background service at localhost:5173 didn't answer. Start it with<br><code>~/news-app/scripts/install-mac.sh</code></p>
        <button onclick="webkit.messageHandlers.feed.postMessage({type:'retry'})">Retry</button></div>
        """
        w.loadHTMLString(html, baseURL: URL(string: "about:blank"))
    }
}

// MARK: - App

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let controller = FeedController()

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMenu()
        window = NSWindow(contentViewController: controller)
        window.title = "My News"
        window.styleMask = [.titled, .closable, .miniaturizable, .resizable] // no .fullSizeContentView: the panel toolbar must sit below the titlebar to be clickable
        window.titlebarAppearsTransparent = false
        window.setContentSize(NSSize(width: 1400, height: 900))
        window.minSize = NSSize(width: 360, height: 400)
        window.center()
        window.setFrameAutosaveName("FeedWindow")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { true }

    private func buildMenu() {
        let main = NSMenu()
        func submenu(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem()
            let menu = NSMenu(title: title)
            items.forEach(menu.addItem)
            holder.submenu = menu
            main.addItem(holder)
        }
        func item(_ title: String, _ action: Selector?, _ key: String, _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = mods
            i.target = target
            return i
        }
        submenu("My News", [
            item("About My News", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
            .separator(),
            item("Hide My News", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            .separator(),
            item("Quit My News", #selector(NSApplication.terminate(_:)), "q"),
        ])
        submenu("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        submenu("View", [
            item("Open Location…", #selector(FeedController.focusAddress), "l", target: controller),
            item("Close Article", #selector(FeedController.closePanel), "w", [.command, .shift], target: controller),
            .separator(),
            item("Reload Feed", #selector(FeedController.reloadFeed), "r", [.command, .shift], target: controller),
        ])
        submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:)), ""),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        NSApp.mainMenu = main
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
