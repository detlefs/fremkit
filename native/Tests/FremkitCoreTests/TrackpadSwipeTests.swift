import CoreGraphics
import XCTest
@testable import FremkitCore

final class TrackpadSwipeTests: XCTestCase {
    private typealias Outcome = TrackpadSwipe.Outcome

    /// Feeds one gesture: a `began`, the `changed` samples, an `ended`.
    private func gesture(_ swipe: inout TrackpadSwipe, _ samples: [(CGFloat, CGFloat)]) -> [Outcome] {
        var out: [Outcome] = []
        for (index, sample) in samples.enumerated() {
            out.append(swipe.feed(index == 0 ? .began : .changed, dx: sample.0, dy: sample.1))
        }
        out.append(swipe.feed(.ended, dx: 0, dy: 0))
        return out
    }

    func testFingersMovingLeftTurnToTheNextPage() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(-4, 0), (-20, 1), (-30, 0), (-30, 2)])
        XCTAssertEqual(out.compactMap(\.swipe), [1])
    }

    func testFingersMovingRightTurnToThePreviousPage() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(4, 0), (20, 1), (30, 0), (30, 2)])
        XCTAssertEqual(out.compactMap(\.swipe), [-1])
    }

    func testAHorizontalGestureNeverReachesThePage() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(-2, 0), (-20, 1), (-60, 0)])
        // The first sample is under the slop and waits; once the gesture is known to be horizontal
        // everything is kept from the web view, the held sample and the end included.
        XCTAssertEqual(out.map(\.verdict), [.hold, .swallow, .swallow, .swallow])
    }

    func testOneGestureTurnsOnePageHoweverLongItIs() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(-40, 0), (-40, 0), (-80, 0), (-200, 0), (-200, 0)])
        XCTAssertEqual(out.compactMap(\.swipe), [1])
    }

    func testAShortHorizontalGestureTurnsNothing() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(-10, 0), (-10, 0), (-10, 0)])
        XCTAssertEqual(out.compactMap(\.swipe), [])
        // Still horizontal, so still not the page's to scroll with.
        XCTAssertEqual(out.last?.verdict, .swallow)
    }

    func testAVerticalGestureIsThePagesWithWhatWasHeld() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(0, -2), (1, -20), (0, -30)])
        // The held first sample is handed over with the one that settles the direction, so the web
        // view sees the gesture from its `began`.
        XCTAssertEqual(out.map(\.verdict), [.hold, .release, .pass, .pass])
        XCTAssertEqual(out.compactMap(\.swipe), [])
    }

    func testAGestureThatEndsUndecidedIsHandedOverWhole() {
        var swipe = TrackpadSwipe()
        let out = gesture(&swipe, [(1, 1), (-1, 0)])
        XCTAssertEqual(out.map(\.verdict), [.hold, .hold, .release])
    }

    func testMomentumFollowsTheGestureItComesFrom() {
        var horizontal = TrackpadSwipe()
        _ = gesture(&horizontal, [(-40, 0), (-40, 0)])
        XCTAssertEqual(horizontal.feed(.momentum, dx: -30, dy: 0), Outcome(verdict: .swallow, swipe: nil))

        var vertical = TrackpadSwipe()
        _ = gesture(&vertical, [(0, -40), (0, -40)])
        XCTAssertEqual(vertical.feed(.momentum, dx: 0, dy: -30), Outcome(verdict: .pass, swipe: nil))
    }

    func testMomentumNeverTurnsAPage() {
        var swipe = TrackpadSwipe()
        _ = gesture(&swipe, [(-10, 0), (-10, 0)])
        let tail = (0..<20).map { _ in swipe.feed(.momentum, dx: -30, dy: 0) }
        XCTAssertEqual(tail.compactMap(\.swipe), [])
    }

    func testAMouseWheelIsLeftToThePage() {
        var swipe = TrackpadSwipe()
        XCTAssertEqual(swipe.feed(.wheel, dx: -120, dy: 0), Outcome(verdict: .pass, swipe: nil))
        XCTAssertEqual(swipe.feed(.wheel, dx: 0, dy: 30), Outcome(verdict: .pass, swipe: nil))
    }

    func testAGestureCancelledBeforeItBeganIsLeftToThePage() {
        var swipe = TrackpadSwipe()
        XCTAssertEqual(swipe.feed(.cancelled, dx: 0, dy: 0), Outcome(verdict: .pass, swipe: nil))
    }

    func testANewGestureForgetsTheLastOne() {
        var swipe = TrackpadSwipe()
        _ = gesture(&swipe, [(-40, 0), (-40, 0)])
        let out = gesture(&swipe, [(0, -40), (0, -40)])
        XCTAssertEqual(out.map(\.verdict), [.release, .pass, .pass])
        let again = gesture(&swipe, [(40, 0), (40, 0)])
        XCTAssertEqual(again.compactMap(\.swipe), [-1])
    }

    func testFingerDeltaFollowsTheFingersWhateverTheScrollSetting() {
        // Natural scrolling: the event already goes the way the fingers do.
        XCTAssertEqual(TrackpadSwipe.fingerDelta(-12, invertedFromDevice: true), -12)
        // The older setting reports the opposite of the fingers.
        XCTAssertEqual(TrackpadSwipe.fingerDelta(12, invertedFromDevice: false), -12)
    }

    func testTheScriptNamesThePagesOwnEventAndOnlyAPageStep() {
        XCTAssertEqual(TrackpadSwipe.script(for: 1),
                       "window.dispatchEvent(new CustomEvent('fremkit:widget-swipe',{detail:1}))")
        XCTAssertEqual(TrackpadSwipe.script(for: -1),
                       "window.dispatchEvent(new CustomEvent('fremkit:widget-swipe',{detail:-1}))")
        XCTAssertNil(TrackpadSwipe.script(for: 0))
        XCTAssertNil(TrackpadSwipe.script(for: 7))
    }
}
