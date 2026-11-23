import CoreGraphics
import Foundation

/**
 Tells a two-finger swipe across the dashboard window from a scroll inside a widget.

 The dashboard is made for a finger. On the Edge the touch driver turns a slide into wheel events,
 and a slide that starts on a widget is seen by the widget's bridge. A trackpad is neither: its
 two-finger gesture arrives as wheel events *inside the widget's frame*, where nothing takes them
 for a page change, and a dashboard is almost nothing but widgets. So the window reads the gesture
 before the web view does: sideways, it turns the page and the web view never hears of it; up or
 down, it is the page's to scroll with, from its first event.

 Pure, so the rule is tested without a trackpad: the window feeds it each scroll event and does
 what the verdict says.
 */
public struct TrackpadSwipe {
    /// What a scroll event is, as far as this rule cares.
    public enum Event {
        /// Fingers down and moving: the gesture starts.
        case began
        case changed
        case ended
        case cancelled
        /// The glide macOS adds once the fingers have left.
        case momentum
        /// A wheel with no gesture around it: a mouse, or anything that reports no phase.
        case wheel
    }

    public enum Verdict: Equatable {
        /// Give the event to the web view.
        case pass
        /// Keep the event: the gesture has not said which way it goes yet.
        case hold
        /// Give the web view the events held so far, then this one.
        case release
        /// Drop the event and any held: the gesture is a page swipe.
        case swallow
    }

    public struct Outcome: Equatable {
        public let verdict: Verdict
        /// `1` for the next page, `-1` for the previous one, when this event completes a swipe.
        public let swipe: Int?

        public init(verdict: Verdict, swipe: Int?) {
            self.verdict = verdict
            self.swipe = swipe
        }
    }

    private enum State {
        case idle
        case undecided(x: CGFloat, y: CGFloat)
        case horizontal(x: CGFloat, fired: Bool)
        case vertical
    }

    /// How far the fingers travel before the gesture is said to go one way or the other.
    private let slop: CGFloat
    /// How far sideways makes a swipe, in points of scroll.
    private let threshold: CGFloat
    private var state: State = .idle
    /// Whether the gesture that just ended was a page swipe, for the momentum that follows it.
    private var lastWasHorizontal = false

    public init(slop: CGFloat = 6, threshold: CGFloat = 60) {
        self.slop = slop
        self.threshold = threshold
    }

    /// `dx` and `dy` are the fingers' own movement (see `fingerDelta`): negative `dx` is leftwards.
    public mutating func feed(_ event: Event, dx: CGFloat, dy: CGFloat) -> Outcome {
        switch event {
        case .wheel:
            return Outcome(verdict: .pass, swipe: nil)
        case .momentum:
            return Outcome(verdict: lastWasHorizontal ? .swallow : .pass, swipe: nil)
        case .began:
            state = .undecided(x: 0, y: 0)
            lastWasHorizontal = false
            return move(dx: dx, dy: dy)
        case .changed:
            return move(dx: dx, dy: dy)
        case .ended, .cancelled:
            defer { state = .idle }
            switch state {
            case .idle, .vertical: return Outcome(verdict: .pass, swipe: nil)
            case .undecided: return Outcome(verdict: .release, swipe: nil)
            case .horizontal:
                lastWasHorizontal = true
                return Outcome(verdict: .swallow, swipe: nil)
            }
        }
    }

    private mutating func move(dx: CGFloat, dy: CGFloat) -> Outcome {
        switch state {
        case .idle, .vertical:
            // `.idle` is a `changed` with no `began` before it: nothing to decide, it is the page's.
            return Outcome(verdict: .pass, swipe: nil)
        case let .undecided(x, y):
            let nx = x + dx
            let ny = y + dy
            guard max(abs(nx), abs(ny)) >= slop else {
                state = .undecided(x: nx, y: ny)
                return Outcome(verdict: .hold, swipe: nil)
            }
            guard abs(nx) > abs(ny) else {
                state = .vertical
                return Outcome(verdict: .release, swipe: nil)
            }
            return travel(to: nx, fired: false)
        case let .horizontal(x, fired):
            return travel(to: x + dx, fired: fired)
        }
    }

    private mutating func travel(to x: CGFloat, fired: Bool) -> Outcome {
        guard !fired, abs(x) >= threshold else {
            state = .horizontal(x: x, fired: fired)
            return Outcome(verdict: .swallow, swipe: nil)
        }
        state = .horizontal(x: x, fired: true)
        // As under a finger on the Edge: sliding left brings the next page in.
        return Outcome(verdict: .swallow, swipe: x < 0 ? 1 : -1)
    }

    /// A scroll delta as the fingers moved, whatever "natural scrolling" is set to: macOS reports
    /// the fingers' own direction with it on and the opposite with it off.
    public static func fingerDelta(_ delta: CGFloat, invertedFromDevice: Bool) -> CGFloat {
        invertedFromDevice ? delta : -delta
    }

    /// The event the dashboard page already turns its pages on when a widget's bridge saw a swipe
    /// (`WIDGET_SWIPE_EVENT` in `ui/src/shared/widgetMessages.ts`, which a test holds this to).
    static let pageEvent = "fremkit:widget-swipe"

    /// What the window runs in the page for a swipe; nil for anything but one page either way.
    public static func script(for swipe: Int) -> String? {
        guard swipe == 1 || swipe == -1 else { return nil }
        return "window.dispatchEvent(new CustomEvent('\(pageEvent)',{detail:\(swipe)}))"
    }
}
