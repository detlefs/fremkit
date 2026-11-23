import CoreGraphics
import Foundation

/**
 The geometry of the dashboard shown in an ordinary window on the Mac.

 The page is the Edge's own screen: a grid of a fixed number of pixels (2560 × 720), which does not
 reflow. The window therefore keeps the page's proportions and zooms the page to its own width,
 the way ⌘− does in a browser: at half the Edge's width, the web view lays the page out on the
 Edge's 2560 pixels and draws them on 1280 points.

 A window manager may size the window from outside (the window is made to live in one's drawer),
 and typically sets a width and leaves the height to the application: `followedHeight` is that
 half of the deal.
 */
public enum DashboardWindowLayout {
    /// The content width the window opens at when the screen has room: half the Edge's.
    public static let preferredWidth: CGFloat = 1280
    /// Below this the widgets are too small to hit.
    public static let minimumWidth: CGFloat = 480

    /// The content height that shows the whole page at `width`, in whole points.
    public static func height(forWidth width: CGFloat, display: CGSize) -> CGFloat {
        guard display.width > 0 else { return 0 }
        return (width * display.height / display.width).rounded()
    }

    /**
     The content size of a window nobody has sized yet.

     - Parameters:
       - display: the page's size in pixels (the Edge's).
       - screen: the room on the screen it opens on.
       - chrome: what the window adds above its content (the title bar).
     */
    public static func initialContentSize(display: CGSize, screen: CGSize, chrome: CGFloat) -> CGSize {
        var width = min(preferredWidth, screen.width)
        let room = screen.height - chrome
        if room > 0, display.height > 0, height(forWidth: width, display: display) > room {
            width = (room * display.width / display.height).rounded(.down)
        }
        return CGSize(width: width, height: height(forWidth: width, display: display))
    }

    /// The frame of a window of that content size, at the top of `screen` and centred across it:
    /// where a drawer coming down from the top edge would leave it.
    public static func initialFrame(contentSize: CGSize, chrome: CGFloat, screen: CGRect) -> CGRect {
        let height = contentSize.height + chrome
        return CGRect(x: (screen.midX - contentSize.width / 2).rounded(),
                      y: screen.maxY - height,
                      width: contentSize.width,
                      height: height)
    }

    /**
     How much to zoom the page so all of it shows in `content`.

     The smaller of the two ratios: a window somebody made shorter than the page's proportions
     shows the whole page narrower rather than cutting its bottom off.
     */
    public static func zoom(content: CGSize, display: CGSize) -> CGFloat {
        guard display.width > 0, display.height > 0, content.width > 0, content.height > 0 else { return 1 }
        return min(content.width / display.width, content.height / display.height)
    }

    /**
     The content height to give the window after it was resized, or nil to leave it as it is.

     Only a change of width is followed. A resize that kept the width changed the height on
     purpose — a window manager that sets both, the green button — and answering it would be two
     programs resizing one window in turns.

     - Parameter previousWidth: the content width at the last resize, nil at the first.
     */
    public static func followedHeight(content: CGSize, previousWidth: CGFloat?, display: CGSize) -> CGFloat? {
        if let previousWidth, abs(content.width - previousWidth) < 0.5 { return nil }
        let wanted = height(forWidth: content.width, display: display)
        guard wanted > 0, abs(wanted - content.height) >= 1 else { return nil }
        return wanted
    }

    /**
     The address the window loads: the kiosk's, without its `kiosk` flag.

     The flag tells the page it is on the Edge, where no pointer may be drawn; in a window on the
     Mac the pointer is how the page is used.
     */
    public static func url(fromKiosk kiosk: URL) -> URL {
        guard var parts = URLComponents(url: kiosk, resolvingAgainstBaseURL: false) else { return kiosk }
        let kept = (parts.queryItems ?? []).filter { $0.name != "kiosk" }
        parts.queryItems = kept.isEmpty ? nil : kept
        return parts.url ?? kiosk
    }

    /**
     True when a new window the page asked for is the admin.

     Without the `kiosk` flag the page opens the admin the way it does in a browser, in a new tab.
     The window has no tabs: that one request is answered with the helper's own admin window, and
     every other is dropped.
     */
    public static func opensAdmin(_ target: URL?, admin: URL, dashboard: URL) -> Bool {
        guard let target, KioskOrigin.sameOrigin(target, as: dashboard),
              KioskOrigin.sameOrigin(admin, as: dashboard) else { return false }
        return target.path == admin.path
    }
}
