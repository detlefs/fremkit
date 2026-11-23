import AppKit
import Foundation
import FremkitCore
import WebKit

/// The pointer drawn over the dashboard in a window: a round "finger" instead of an arrow.
///
/// The page is made to be touched, so nothing on it answers a hover and an arrow gives no sign of
/// where a click will land on widgets drawn at half their size. The disc is the fingertip; it
/// shrinks and fills while the button is down, which is the only feedback a press gets.
private enum TouchCursor {
    static let idle = make(diameter: 22, fill: 0.28)
    static let pressed = make(diameter: 15, fill: 0.8)

    private static func make(diameter: CGFloat, fill: CGFloat) -> NSCursor {
        let side: CGFloat = 32
        let image = NSImage(size: NSSize(width: side, height: side), flipped: false) { _ in
            let inset = (side - diameter) / 2
            let path = NSBezierPath(ovalIn: NSRect(x: inset, y: inset, width: diameter, height: diameter))
            NSColor.white.withAlphaComponent(fill).setFill()
            path.fill()
            // A dark ring under a light one, so the disc reads on a light page and on a dark one.
            NSColor.black.withAlphaComponent(0.55).setStroke()
            path.lineWidth = 3
            path.stroke()
            NSColor.white.setStroke()
            path.lineWidth = 1.5
            path.stroke()
            return true
        }
        return NSCursor(image: image, hotSpot: NSPoint(x: side / 2, y: side / 2))
    }
}

/// The web view of the dashboard window: the kiosk's, plus what a pointer and a trackpad need.
private final class DashboardWebView: WKWebView {
    /// A two-finger swipe across the window: `1` for the next page, `-1` for the previous one.
    var onSwipe: ((Int) -> Void)?

    private var swipe = TrackpadSwipe()
    /// The scroll events of a gesture that has not said which way it goes yet.
    private var held: [NSEvent] = []
    private var pressed = false

    // As on the kiosk: the first click reaches the page instead of only activating the window.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    // As on the kiosk: a press is the page's own gesture, never WebKit's menu.
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        menu.removeAllItems()
    }

    // MARK: Pointer

    /// One cursor rectangle over the whole view. WebKit sets the pointer each document asks for
    /// (the arrow, in the page and in every widget) unless AppKit has a cursor rectangle in force,
    /// which is the one way to choose the pointer over frames this process does not script.
    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: pressed ? TouchCursor.pressed : TouchCursor.idle)
    }

    private func setPressed(_ value: Bool) {
        pressed = value
        window?.invalidateCursorRects(for: self)
        // The rectangles are read again at the next pointer move; a press that does not move
        // would otherwise show nothing.
        (value ? TouchCursor.pressed : TouchCursor.idle).set()
    }

    override func mouseDown(with event: NSEvent) {
        setPressed(true)
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        setPressed(false)
        super.mouseUp(with: event)
    }

    // MARK: Trackpad

    /// Reads each two-finger gesture before the page does; see `TrackpadSwipe`.
    override func scrollWheel(with event: NSEvent) {
        let kind: TrackpadSwipe.Event
        if !event.momentumPhase.isEmpty {
            kind = .momentum
        } else if event.phase.contains(.began) {
            kind = .began
        } else if event.phase.contains(.changed) || event.phase.contains(.stationary) {
            kind = .changed
        } else if event.phase.contains(.ended) {
            kind = .ended
        } else if event.phase.contains(.cancelled) {
            kind = .cancelled
        } else if event.phase.contains(.mayBegin) {
            // Fingers resting, nothing moved: not part of the decision.
            super.scrollWheel(with: event)
            return
        } else {
            kind = .wheel
        }
        let inverted = event.isDirectionInvertedFromDevice
        let outcome = swipe.feed(kind,
                                 dx: TrackpadSwipe.fingerDelta(event.scrollingDeltaX, invertedFromDevice: inverted),
                                 dy: TrackpadSwipe.fingerDelta(event.scrollingDeltaY, invertedFromDevice: inverted))
        switch outcome.verdict {
        case .pass:
            super.scrollWheel(with: event)
        case .hold:
            held.append(event)
        case .release:
            let earlier = held
            held = []
            for one in earlier { super.scrollWheel(with: one) }
            super.scrollWheel(with: event)
        case .swallow:
            held = []
        }
        if let step = outcome.swipe { onSwipe?(step) }
    }
}

/**
 The dashboard in an ordinary window on the Mac: the Edge's own screen, zoomed to the window.

 For a Mac away from its Edge, or a window manager's drawer: the same pages and widgets, used with
 the pointer and the trackpad. It is a normal titled, resizable window on purpose — that is what a
 window manager takes — with a title bar that melts into the page's black. Nothing here places or
 slides it; it only keeps its proportions (`DashboardWindowLayout`).

 The page is loaded and pinned exactly as the kiosk's is: signed in through a one-time link from
 the server that proved it is ours, its main frame held to that origin and its frames to widget
 documents.

 Closing the window lets the page go; the next open builds a new one. Whether it was open is
 remembered, so the helper brings it back at launch where it was.
 */
final class DashboardWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private static let autosaveName = "FremkitDashboardWindow"
    private static let openKey = "FremkitDashboardWindowOpen"
    private static let presenceName = "dashboard"
    private static let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
    /// Delay between a failed load and the next attempt, as on the kiosk.
    private static let retryDelay: TimeInterval = 3

    private var window: NSWindow?
    private var webView: DashboardWebView?
    private let url: URL
    private let adminURL: URL
    /// The page's size in pixels: the Edge's.
    private let display: CGSize
    private let access: ServerAccess
    private let presence: AppPresence
    private var retryWork: DispatchWorkItem?
    /// The content width at the last resize; see `DashboardWindowLayout.followedHeight`.
    private var lastContentWidth: CGFloat?

    /// The Edge display's frame in AppKit space: the kiosk covers it, so the window never sits there.
    var kioskFrame: NSRect?
    /// The page asked for the admin (a long press on its page dots).
    var onOpenAdmin: (() -> Void)?

    /// - Parameter kioskURL: the address the kiosk shows; the window shows the same screen.
    init(kioskURL: URL, adminURL: URL, display: CGSize, access: ServerAccess, presence: AppPresence) {
        self.url = DashboardWindowLayout.url(fromKiosk: kioskURL)
        self.adminURL = adminURL
        self.display = display
        self.access = access
        self.presence = presence
    }

    /// Whether the window was open when the helper last ran.
    static var wasOpen: Bool { UserDefaults.standard.bool(forKey: openKey) }

    var isOpen: Bool { window != nil }
    var isKey: Bool { window?.isKeyWindow == true }

    // MARK: - Opening and closing

    /// Shows the window, building it when it is not there. `activating: false` is the launch: the
    /// window comes back without taking the keyboard from whatever the user is doing.
    func show(activating: Bool = true) {
        presence.hold(Self.presenceName)
        UserDefaults.standard.set(true, forKey: Self.openKey)
        let window = self.window ?? build()
        rescueIfBuried(window)
        if activating {
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        } else {
            window.orderFront(nil)
        }
    }

    /// Closes the window for good, as its close button does.
    func close() {
        UserDefaults.standard.set(false, forKey: Self.openKey)
        window?.close()
    }

    private func build() -> NSWindow {
        let screens = NSScreen.screens.map(\.visibleFrame)
        let screen = AdminPlacement.target(screens: screens, kiosk: kioskFrame)
            ?? NSScreen.main?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let chrome = NSWindow.frameRect(forContentRect: .zero, styleMask: Self.style).height
        let content = DashboardWindowLayout.initialContentSize(display: display, screen: screen.size, chrome: chrome)
        let frame = DashboardWindowLayout.initialFrame(contentSize: content, chrome: chrome, screen: screen)

        let window = NSWindow(contentRect: NSWindow.contentRect(forFrameRect: frame, styleMask: Self.style),
                              styleMask: Self.style,
                              backing: .buffered,
                              defer: false)
        // The title is for the window list, Mission Control and a window manager's search; on
        // screen the bar is the page's own black with the three buttons on it.
        window.title = L10n.string(.dashboardWindowTitle)
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.backgroundColor = .black
        window.appearance = NSAppearance(named: .darkAqua)
        window.isReleasedWhenClosed = false
        window.delegate = self
        // A drag on the window's edge keeps the page's proportions; a resize from outside is
        // answered in `windowDidResize`.
        window.contentAspectRatio = display
        let minimum = DashboardWindowLayout.minimumWidth
        window.contentMinSize = NSSize(width: minimum,
                                       height: DashboardWindowLayout.height(forWidth: minimum, display: display))
        // Size and position survive launches; the frame above is only the first-run default.
        window.setFrameAutosaveName(Self.autosaveName)

        let configuration = WKWebViewConfiguration()
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        // As on the kiosk: a drag across the page is a swipe, never a text selection.
        if #available(macOS 11.3, *) { configuration.preferences.isTextInteractionEnabled = false }
        let size = window.contentLayoutRect.size
        let webView = DashboardWebView(frame: NSRect(origin: .zero, size: size), configuration: configuration)
        webView.autoresizingMask = [.width, .height]
        webView.underPageBackgroundColor = .black
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.onSwipe = { [weak webView] step in
            guard let script = TrackpadSwipe.script(for: step) else { return }
            webView?.evaluateJavaScript(script, completionHandler: nil)
        }
        window.contentView = webView

        self.window = window
        self.webView = webView
        lastContentWidth = nil
        fit()
        load()
        return window
    }

    /// Moves the window back onto a usable screen when its remembered frame is under the kiosk or
    /// on a display that is gone. See `AdminPlacement`.
    private func rescueIfBuried(_ window: NSWindow) {
        let screens = NSScreen.screens.map(\.visibleFrame)
        guard let rescued = AdminPlacement.rescue(frame: window.frame,
                                                  size: window.frame.size,
                                                  screens: screens,
                                                  kiosk: kioskFrame) else { return }
        window.setFrame(rescued, display: false)
    }

    // MARK: - Geometry

    /// Zooms the page to the window, and gives the window the height its new width calls for.
    private func fit() {
        guard let window, let webView else { return }
        let content = window.contentLayoutRect.size
        webView.pageZoom = DashboardWindowLayout.zoom(content: content, display: display)

        let previous = lastContentWidth
        lastContentWidth = content.width
        // A drag keeps the proportions by itself, and a full-screen window is the system's to size.
        guard !window.inLiveResize, !window.styleMask.contains(.fullScreen) else { return }
        guard let height = DashboardWindowLayout.followedHeight(content: content,
                                                                previousWidth: previous,
                                                                display: display) else { return }
        // Not from inside the resize that is being reported: whoever is resizing the window from
        // outside may not have finished.
        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window else { return }
            let width = window.contentLayoutRect.width
            // The window moved on meanwhile; the resize that did it gets its own answer.
            guard abs(width - content.width) < 0.5 else { return }
            let wanted = window.frameRect(forContentRect: NSRect(x: 0, y: 0, width: width, height: height)).height
            var frame = window.frame
            // The top edge stays where it is: the window hangs from it.
            frame.origin.y += frame.height - wanted
            frame.size.height = wanted
            window.setFrame(frame, display: true)
        }
    }

    // MARK: - Content

    /// Loads the dashboard through a fresh one-time sign-in link; without one — nothing proved it
    /// is our server on the port, or it is not up yet — nothing is loaded and it is tried again.
    private func load() {
        access.signInURL(for: url) { [weak self] signIn in
            guard let self, let webView = self.webView else { return }
            guard let signIn else { self.scheduleRetry(); return }
            webView.load(URLRequest(url: signIn))
        }
    }

    /// Reloads the page; used when the server comes up or restarts, and by ⌘R.
    func reload() {
        guard webView != nil else { return }
        retryWork?.cancel()
        retryWork = nil
        load()
    }

    private func scheduleRetry() {
        guard retryWork == nil, webView != nil else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.retryWork = nil
            self.load()
        }
        retryWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.retryDelay, execute: work)
    }

    // MARK: - NSWindowDelegate

    func windowDidResize(_ notification: Notification) { fit() }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // The close button, or ⌘W: the user's own decision, so the window stays closed next launch.
        UserDefaults.standard.set(false, forKey: Self.openKey)
        return true
    }

    func windowWillClose(_ notification: Notification) {
        retryWork?.cancel()
        retryWork = nil
        let closing = window
        let page = webView
        page?.navigationDelegate = nil
        page?.uiDelegate = nil
        window = nil
        webView = nil
        presence.release(Self.presenceName)
        // Let go of both once the close is over, not in the middle of it.
        DispatchQueue.main.async {
            closing?.delegate = nil
            closing?.contentView = nil
            _ = page
        }
    }

    // MARK: - WKUIDelegate

    /// The page opens the admin in a new tab when it is not on the kiosk; here that is the
    /// helper's admin window. Nothing else the page or a widget asks a new window for opens.
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.sourceFrame.isMainFrame,
           DashboardWindowLayout.opensAdmin(navigationAction.request.url, admin: adminURL, dashboard: url) {
            onOpenAdmin?()
        }
        return nil
    }

    // MARK: - WKNavigationDelegate

    /// The kiosk's rule: the main frame stays on the dashboard's origin, and a frame is only ever
    /// a widget document (`WidgetFrames`).
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard navigationAction.targetFrame?.isMainFrame != false else {
            if WidgetFrames.allows(navigationAction.request.url, on: url) {
                decisionHandler(.allow)
            } else {
                NSLog("fremkit: dashboard window refused a frame navigation outside /widgets/")
                decisionHandler(.cancel)
            }
            return
        }
        if KioskOrigin.sameOrigin(navigationAction.request.url, as: url) {
            decisionHandler(.allow)
        } else {
            NSLog("fremkit: dashboard window refused a navigation away from the dashboard")
            decisionHandler(.cancel)
        }
    }

    /// A dashboard the server refused (401) — restarted, or the session expired — is retried with
    /// a new sign-in, like one that failed to load.
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if navigationResponse.isForMainFrame,
           (navigationResponse.response as? HTTPURLResponse)?.statusCode == 401 {
            scheduleRetry()
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        scheduleRetry()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        scheduleRetry()
    }
}
