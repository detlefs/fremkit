import CoreGraphics
import XCTest
@testable import FremkitCore

final class FenceMathTests: XCTestCase {
    // Global bounds of the Edge display: y runs from -1309 (top) to -589 (bottom).
    private let edge = CGRect(x: 1950, y: -1309, width: 2560, height: 720)
    // The real primary display. It touches none of the Edge's sides.
    private let primary = CGRect(x: 0, y: 0, width: 1512, height: 982)
    // A fictional display wrapping the Edge on every side, used to exercise the side projection.
    private let around = CGRect(x: 1000, y: -2000, width: 4000, height: 2500)

    func testAMoveNearThePushIsNotAMissedPush() {
        let pushedTo = CGPoint(x: 2725, y: -587)
        // A mouse still pushed upward lands a few points into the Edge again: the push took.
        XCTAssertFalse(FenceMath.missedPush(CGPoint(x: 2727, y: -592), pushedTo: pushedTo))
        XCTAssertFalse(FenceMath.missedPush(CGPoint(x: 2725, y: -660), pushedTo: pushedTo))
        XCTAssertFalse(FenceMath.missedPush(CGPoint(x: 2725, y: -900), pushedTo: nil))
    }

    func testAMoveDeepInsideTheEdgeAfterAPushIsAMissedPush() {
        // The case seen on the owner's Mac: pushed under the Edge, seen again in its bottom bar
        // and further up, as if the push had never happened.
        let pushedTo = CGPoint(x: 2725, y: -587)
        XCTAssertTrue(FenceMath.missedPush(CGPoint(x: 2740, y: -760), pushedTo: pushedTo))
        XCTAssertTrue(FenceMath.missedPush(CGPoint(x: 3100, y: -620), pushedTo: pushedTo))
    }

    func testPointOutsideEdgeIsLeftAlone() {
        XCTAssertNil(FenceMath.clamp(CGPoint(x: 100, y: 100), edge: edge, last: nil, safe: primary))
        XCTAssertNil(FenceMath.clamp(CGPoint(x: 5000, y: -700), edge: edge,
                                     last: CGPoint(x: 100, y: 100), safe: primary))
    }

    func testPointInsideEdgeReturnsLastKnownOutsidePosition() {
        let last = CGPoint(x: 800, y: 400)
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 3000, y: -700), edge: edge, last: last, safe: primary),
                       last)
    }

    func testLastPositionInsideEdgeIsIgnoredAndTheEdgeIsProjected() {
        let last = CGPoint(x: 2000, y: -1000)
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 3000, y: -700), edge: edge, last: last, safe: around),
                       CGPoint(x: 3000, y: -588))
    }

    func testProjectionOnNearestEdgeWithoutLastPosition() {
        // Nearest side of (3000, -700) is the bottom edge at maxY = -589.
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 3000, y: -700), edge: edge, last: nil, safe: around),
                       CGPoint(x: 3000, y: -588))
        // Close to the left side.
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 1960, y: -950), edge: edge, last: nil, safe: around),
                       CGPoint(x: 1949, y: -950))
        // Close to the right side.
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 4500, y: -950), edge: edge, last: nil, safe: around),
                       CGPoint(x: 4511, y: -950))
        // Close to the top side.
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 3000, y: -1300), edge: edge, last: nil, safe: around),
                       CGPoint(x: 3000, y: -1310))
    }

    func testFallbackLandsInsideTheSafeRectangleWithTheRealLayout() {
        // With the real layout the Edge touches no other display, so every side projection lands
        // on no display at all and the cursor must go to the centre of the primary instead.
        let centre = CGPoint(x: 756, y: 491)
        for point in [CGPoint(x: 3000, y: -700),
                      CGPoint(x: 1960, y: -950),
                      CGPoint(x: 4500, y: -950),
                      CGPoint(x: 3000, y: -1300)] {
            let clamped = FenceMath.clamp(point, edge: edge, last: nil, safe: primary)
            XCTAssertEqual(clamped, centre)
            XCTAssertTrue(primary.contains(clamped ?? .zero))
        }
    }

    func testCornerTieBreakPrefersTheLeftSide() {
        // Exactly in the top-left corner the left and top distances tie; left wins.
        XCTAssertEqual(FenceMath.clamp(CGPoint(x: 1950, y: -1309), edge: edge, last: nil, safe: around),
                       CGPoint(x: 1949, y: -1309))
    }

    // MARK: - The patrol, which looks at a pointer that is not moving

    func testPatrolPushesAPointerThatIsSimplyResting() {
        // No event brought it here: an application warped it, or a display moved under it.
        let last = CGPoint(x: 800, y: 400)
        XCTAssertEqual(FenceMath.patrol(cursor: CGPoint(x: 3000, y: -900), edge: edge,
                                        last: last, displays: [primary, edge], safe: primary, driven: false), last)
    }

    func testPatrolLeavesAPointerOnAnotherDisplayAlone() {
        XCTAssertNil(FenceMath.patrol(cursor: CGPoint(x: 100, y: 100), edge: edge,
                                      last: nil, displays: [primary, edge], safe: primary, driven: false))
    }

    func testPatrolStandsBackWhileAGestureOwnsTheCursor() {
        // The driver puts the cursor on the panel on purpose and restores it afterwards.
        XCTAssertNil(FenceMath.patrol(cursor: CGPoint(x: 3000, y: -900), edge: edge,
                                      last: nil, displays: [primary, edge], safe: primary, driven: true))
    }

    func testPatrolDoesNothingWithoutAnEdgeOrAPosition() {
        XCTAssertNil(FenceMath.patrol(cursor: CGPoint(x: 3000, y: -900), edge: nil,
                                      last: nil, displays: [primary, edge], safe: primary, driven: false))
        XCTAssertNil(FenceMath.patrol(cursor: nil, edge: edge, last: nil, displays: [primary, edge],
                                      safe: primary, driven: false))
    }

    func testPatrolIgnoresALastPositionThatIsOnNoDisplayAnyMore() {
        // A display the pointer was on was unplugged or moved: pushing it back to where it was
        // would land on no display, the system would clamp it onto the Edge again, and the patrol
        // would push it there every 200 ms for ever.
        let stale = CGPoint(x: -800, y: 400)
        XCTAssertEqual(FenceMath.patrol(cursor: CGPoint(x: 3000, y: -900), edge: edge, last: stale,
                                        displays: [primary, edge], safe: primary, driven: false),
                       CGPoint(x: primary.midX, y: primary.midY))
        XCTAssertTrue(primary.contains(FenceMath.patrol(cursor: CGPoint(x: 3000, y: -900), edge: edge, last: stale,
                                                        displays: [primary, edge], safe: primary,
                                                        driven: false) ?? .zero))
    }

    func testUsableLastKeepsOnlyAPointOnADisplayOutsideTheEdge() {
        let displays = [primary, edge]
        XCTAssertEqual(FenceMath.usableLast(CGPoint(x: 800, y: 400), edge: edge, displays: displays),
                       CGPoint(x: 800, y: 400))
        XCTAssertNil(FenceMath.usableLast(CGPoint(x: -800, y: 400), edge: edge, displays: displays))
        XCTAssertNil(FenceMath.usableLast(CGPoint(x: 3000, y: -900), edge: edge, displays: displays))
        XCTAssertNil(FenceMath.usableLast(nil, edge: edge, displays: displays))
        // No display list at all is no proof of anything: the point is not trusted.
        XCTAssertNil(FenceMath.usableLast(CGPoint(x: 800, y: 400), edge: edge, displays: []))
    }
}
