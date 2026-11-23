import CoreGraphics
import Foundation
import XCTest
@testable import FremkitCore

private let edge = CGSize(width: 2560, height: 720)
/// The room a 1512 × 982 laptop screen leaves under its menu bar.
private let laptop = CGRect(x: 0, y: 0, width: 1512, height: 944)
private let titleBar: CGFloat = 28

final class DashboardWindowLayoutTests: XCTestCase {
    func testOpensAtHalfTheEdgeWhenTheScreenHasRoom() {
        let size = DashboardWindowLayout.initialContentSize(display: edge, screen: laptop.size, chrome: titleBar)
        XCTAssertEqual(size, CGSize(width: 1280, height: 360))
    }

    func testOpensNoWiderThanANarrowScreen() {
        let size = DashboardWindowLayout.initialContentSize(display: edge, screen: CGSize(width: 1024, height: 700), chrome: titleBar)
        XCTAssertEqual(size, CGSize(width: 1024, height: 288))
    }

    func testOpensNoTallerThanAShortScreen() {
        let size = DashboardWindowLayout.initialContentSize(display: edge, screen: CGSize(width: 1512, height: 208), chrome: titleBar)
        XCTAssertEqual(size, CGSize(width: 640, height: 180))
    }

    func testOpensAtTheTopOfTheScreenAndCentred() {
        let frame = DashboardWindowLayout.initialFrame(contentSize: CGSize(width: 1280, height: 360), chrome: titleBar, screen: laptop)
        XCTAssertEqual(frame, CGRect(x: 116, y: 556, width: 1280, height: 388))
        XCTAssertEqual(frame.maxY, laptop.maxY)
    }

    func testZoomsThePageToTheWindowsWidth() {
        XCTAssertEqual(DashboardWindowLayout.zoom(content: CGSize(width: 1280, height: 360), display: edge), 0.5)
        XCTAssertEqual(DashboardWindowLayout.zoom(content: CGSize(width: 2560, height: 720), display: edge), 1)
    }

    func testAWindowTooShortShowsTheWholePageNarrower() {
        XCTAssertEqual(DashboardWindowLayout.zoom(content: CGSize(width: 1280, height: 180), display: edge), 0.25)
    }

    func testAWindowTooTallKeepsThePageAtItsWidth() {
        XCTAssertEqual(DashboardWindowLayout.zoom(content: CGSize(width: 1280, height: 900), display: edge), 0.5)
    }

    func testZoomIsOneWhenThereIsNothingToMeasure() {
        XCTAssertEqual(DashboardWindowLayout.zoom(content: .zero, display: edge), 1)
        XCTAssertEqual(DashboardWindowLayout.zoom(content: CGSize(width: 1280, height: 360), display: .zero), 1)
    }

    func testFollowsANewWidthWithTheHeightThatShowsThePage() {
        // A window manager stretched the window across the laptop and left the height alone.
        let height = DashboardWindowLayout.followedHeight(content: CGSize(width: 1512, height: 360), previousWidth: 1280, display: edge)
        XCTAssertEqual(height, 425)
    }

    func testFollowsTheFirstResize() {
        let height = DashboardWindowLayout.followedHeight(content: CGSize(width: 1512, height: 360), previousWidth: nil, display: edge)
        XCTAssertEqual(height, 425)
    }

    func testLeavesAHeightSomebodySetOnPurpose() {
        // Same width as last time: only the height moved, and it is not ours to move back.
        XCTAssertNil(DashboardWindowLayout.followedHeight(content: CGSize(width: 1512, height: 600), previousWidth: 1512, display: edge))
    }

    func testLeavesAWindowAlreadyInProportion() {
        XCTAssertNil(DashboardWindowLayout.followedHeight(content: CGSize(width: 1512, height: 425), previousWidth: 1280, display: edge))
        // Within a point: the rounding of a live resize is not a reason to resize again.
        XCTAssertNil(DashboardWindowLayout.followedHeight(content: CGSize(width: 1511, height: 425.5), previousWidth: 1280, display: edge))
    }

    func testTheWindowLoadsTheKiosksAddressWithoutItsFlag() {
        let kiosk = URL(string: "http://127.0.0.1:4242/?kiosk=1")!
        XCTAssertEqual(DashboardWindowLayout.url(fromKiosk: kiosk).absoluteString, "http://127.0.0.1:4242/")
        let named = URL(string: "http://127.0.0.1:4242/?screen=desk&kiosk=1")!
        XCTAssertEqual(DashboardWindowLayout.url(fromKiosk: named).absoluteString, "http://127.0.0.1:4242/?screen=desk")
        let plain = URL(string: "http://127.0.0.1:4242/")!
        XCTAssertEqual(DashboardWindowLayout.url(fromKiosk: plain), plain)
    }

    func testOnlyTheAdminOfThisServerOpensTheAdminWindow() {
        let dashboard = URL(string: "http://127.0.0.1:4242/")!
        let admin = URL(string: "http://127.0.0.1:4242/admin")!
        XCTAssertTrue(DashboardWindowLayout.opensAdmin(URL(string: "http://127.0.0.1:4242/admin"), admin: admin, dashboard: dashboard))
        XCTAssertFalse(DashboardWindowLayout.opensAdmin(URL(string: "http://127.0.0.1:4242/"), admin: admin, dashboard: dashboard))
        XCTAssertFalse(DashboardWindowLayout.opensAdmin(URL(string: "http://127.0.0.1:4301/admin"), admin: admin, dashboard: dashboard))
        XCTAssertFalse(DashboardWindowLayout.opensAdmin(URL(string: "https://example.com/admin"), admin: admin, dashboard: dashboard))
        XCTAssertFalse(DashboardWindowLayout.opensAdmin(nil, admin: admin, dashboard: dashboard))
    }
}
