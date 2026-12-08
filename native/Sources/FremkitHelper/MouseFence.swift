import ApplicationServices
import CoreGraphics
import Foundation
import FremkitCore

/// Whether the fence is really filtering events, and why not when it is not.
///
/// The menu checkmark reflects the config flag; this reflects reality.
enum FenceState: Equatable {
    /// Not requested, or stopped.
    case off
    /// The event tap is installed and filtering.
    case active
    /// The tap could not be created: Accessibility has not been granted yet.
    case missingPermission
}

/// Keeps the mouse pointer out of the Edge display, which is a dashboard and not a workspace.
///
/// A session event tap rewrites every pointer motion that lands inside the Edge bounds, except
/// the helper's own synthetic events (recognised by their source `userData`).
final class MouseFence {
    /// Delay between two attempts to create the tap while Accessibility is missing.
    private static let retryInterval: TimeInterval = 5

    /**
     How often the pointer's real position is looked at, over and above the events the tap sees.

     Short enough that a cursor that lands on the panel is gone before a hand reaches the mouse,
     long enough for the cost to be negligible: each tick allocates one empty `CGEvent` to read
     the cursor position and lists the active displays, and posts nothing.
     */
    private static let patrolInterval: TimeInterval = 0.2

    /// Bounds of the Edge display; the fence does nothing while this is nil.
    var edge: CGRect? {
        // The displays moved: the last position outside the old Edge may now be on no display,
        // or on the Edge itself.
        didSet { if edge != oldValue { last = nil } }
    }

    /// Called on the main thread whenever the effective state changes.
    var onStateChange: ((FenceState) -> Void)?

    /// Asked before the patrol pushes: true while a touch gesture owns the cursor on purpose.
    var cursorIsDriven: () -> Bool = { false }

    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var patrolTimer: Timer?
    /// Latest pointer position seen outside `edge`, where the cursor is pushed back to.
    private var last: CGPoint?
    /// True between `start()` and `stop()`, even while the tap itself is missing.
    private var wantsRunning = false
    private var retryTimer: Timer?

    /// Where the tap last pushed the pointer to, while it keeps landing on the Edge; nil once a
    /// move lands outside it.
    private var pushedTo: CGPoint?
    /// Pushes in a row after which the pointer showed up far from where it was sent.
    private var missedPushes = 0
    /// The point the next deferred push warps to; see `push(to:)`.
    private var pendingPush: CGPoint?

    private(set) var isRunning = false

    private(set) var state: FenceState = .off {
        didSet {
            guard state != oldValue else { return }
            onStateChange?(state)
        }
    }

    init(edge: CGRect?) {
        self.edge = edge
    }

    deinit { stop() }

    // MARK: - Lifecycle

    /// Starts the tap, retrying in the background while Accessibility is not granted yet.
    ///
    /// Returns whether the tap is up right now. `CGEvent.tapCreate` returns nil until the user
    /// has granted Accessibility, which happens long after launch, so a first failure is normal
    /// and not final. The prompt itself is raised once at launch by `AppDelegate`.
    @discardableResult
    func start() -> Bool {
        wantsRunning = true
        // Before the tap, and whatever becomes of it: warping the cursor needs no permission, so
        // the patrol is the half of the fence that works on a Mac that granted nothing.
        startPatrol()
        guard !isRunning else { return true }

        if createTap() {
            stopRetrying()
            state = .active
            return true
        }

        FileHandle.standardError.write(Data(
            "fremkit: mouse fence needs Accessibility access; until then the patrol pushes the pointer back, but a move across the panel is not filtered\n".utf8))
        state = .missingPermission
        startRetrying()
        return false
    }

    func stop() {
        wantsRunning = false
        stopRetrying()
        stopPatrol()
        // Whether or not the tap ever came up: the patrol writes `last` too.
        last = nil
        pushedTo = nil
        missedPushes = 0
        pendingPush = nil

        guard isRunning else {
            state = .off
            return
        }
        if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        source = nil
        tap = nil
        isRunning = false
        state = .off
    }

    // MARK: - Tap creation and retry

    private func createTap() -> Bool {
        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.otherMouseDragged.rawValue)

        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: { _, type, event, refcon in
                guard let refcon else { return Unmanaged.passUnretained(event) }
                let fence = Unmanaged<MouseFence>.fromOpaque(refcon).takeUnretainedValue()
                return fence.handle(type: type, event: event)
            },
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else { return false }

        self.tap = tap
        source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        if let source { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
        CGEvent.tapEnable(tap: tap, enable: true)
        isRunning = true
        return true
    }

    private func startRetrying() {
        guard retryTimer == nil else { return }
        // `.common` so the retry keeps ticking while a menu is being tracked.
        let timer = Timer(timeInterval: Self.retryInterval, repeats: true) { [weak self] _ in
            self?.retryTick()
        }
        RunLoop.main.add(timer, forMode: .common)
        retryTimer = timer
    }

    private func stopRetrying() {
        retryTimer?.invalidate()
        retryTimer = nil
    }

    /// One retry attempt: keep trying while the Accessibility grant is missing, and give the tap
    /// one last chance once it lands. A tap that still fails with the grant in place will not
    /// start working on its own, so retrying forever would be pointless.
    private func retryTick() {
        guard wantsRunning, !isRunning else {
            stopRetrying()
            return
        }
        if createTap() {
            stopRetrying()
            state = .active
            return
        }
        if AXIsProcessTrusted() {
            NSLog("fremkit: mouse fence tap still fails although Accessibility is granted; giving up")
            stopRetrying()
        }
    }

    // MARK: - Patrol

    private func startPatrol() {
        guard patrolTimer == nil else { return }
        // `.common` so the patrol keeps ticking while a menu is being tracked, which is exactly
        // when a stray pointer is most in the way.
        let timer = Timer(timeInterval: Self.patrolInterval, repeats: true) { [weak self] _ in
            self?.patrolTick()
        }
        // A quarter of the interval: the push stays well under a glance, and the system may
        // coalesce the wake-ups.
        timer.tolerance = 0.05
        RunLoop.main.add(timer, forMode: .common)
        patrolTimer = timer
    }

    private func stopPatrol() {
        patrolTimer?.invalidate()
        patrolTimer = nil
    }

    /// One look at where the pointer actually is, and a push back when it is on the Edge.
    private func patrolTick() {
        guard wantsRunning else { return }
        // The main display is the one rectangle guaranteed to exist and to hold a cursor.
        let safe = CGDisplayBounds(CGMainDisplayID())
        let displays = Self.activeDisplayBounds()
        // A `last` left on no display by a rearrangement is dropped here, so neither the patrol
        // nor the tap sends the pointer there again.
        if let edge { last = FenceMath.usableLast(last, edge: edge, displays: displays) }
        guard let clamped = FenceMath.patrol(cursor: CGEvent(source: nil)?.location,
                                             edge: edge,
                                             last: last,
                                             displays: displays,
                                             safe: safe,
                                             driven: cursorIsDriven()) else { return }
        last = clamped
        Self.warp(to: clamped)
    }

    // MARK: - Pushing the pointer back

    /**
     Moves the pointer to `point` and ties it to the mouse again.

     Not `warpCursor(to:)`, which unties the mouse for the duration of the warp. On the owner's Mac
     the fence's pushes stopped taking with it: the system reported the pointer where it had been
     sent while the pointer itself, and every move the tap saw, stayed on the Edge. A warp followed
     by re-tying the mouse is what put it back. Re-tying also lifts the short pause the system
     puts on the mouse after a warp, so the pointer does not stall under the Edge.
     */
    private static func warp(to point: CGPoint) {
        let warped = CGWarpMouseCursorPosition(point)
        let tied = CGAssociateMouseAndMouseCursorPosition(1)
        if warped != .success || tied != .success {
            NSLog("fremkit: fence push to (%.0f, %.0f) failed: warp %d, associate %d",
                  point.x, point.y, warped.rawValue, tied.rawValue)
        }
    }

    /**
     Pushes the pointer to `point` once the tap callback has returned.

     The window server waits for the callback before it delivers the event, and each warp is a
     round trip to it: three of them per mouse event made the mouse crawl, and a warp made in the
     middle of an event's delivery may be overtaken by that very event. The event itself already
     carries `point`; the warp follows it, and a burst of moves gives one warp to the latest point.
     */
    private func push(to point: CGPoint) {
        let scheduled = pendingPush != nil
        pendingPush = point
        guard !scheduled else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, let point = self.pendingPush else { return }
            self.pendingPush = nil
            Self.warp(to: point)
        }
    }

    /// Counts the pushes that did not take, and says so once per episode.
    private func notePush(from location: CGPoint) {
        guard FenceMath.missedPush(location, pushedTo: pushedTo) else {
            missedPushes = 0
            return
        }
        missedPushes += 1
        if missedPushes == 3 {
            NSLog("fremkit: fence pushes are not taking: the pointer is at (%.0f, %.0f) after being sent to (%.0f, %.0f)",
                  location.x, location.y, pushedTo?.x ?? 0, pushedTo?.y ?? 0)
        }
    }

    /// The bounds of every active display, the Edge included, in global coordinates.
    private static func activeDisplayBounds() -> [CGRect] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).map(CGDisplayBounds)
    }

    // MARK: - Tap callback

    private func handle(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        // The system disables a tap that is too slow, or when the user asks it to.
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return Unmanaged.passUnretained(event)
        }

        // Let the helper's own synthetic events through, or the touch panel could not
        // drive the pointer on the Edge display at all.
        if event.getIntegerValueField(.eventSourceUserData) == EventPoster.userData {
            return Unmanaged.passUnretained(event)
        }

        guard let edge else { return Unmanaged.passUnretained(event) }

        let location = event.location
        // The main display is the one rectangle guaranteed to exist and to hold a cursor, so it
        // is where the fence sends the pointer when it has no last-known outside position.
        let safe = CGDisplayBounds(CGMainDisplayID())
        guard let clamped = FenceMath.clamp(location, edge: edge, last: last, safe: safe) else {
            last = location
            pushedTo = nil
            missedPushes = 0
            return Unmanaged.passUnretained(event)
        }

        notePush(from: location)
        // Remember where the pointer was pushed back to, so the next event inside the Edge clamps
        // to this point instead of taking the cold fallback a second time.
        last = clamped
        pushedTo = clamped
        push(to: clamped)
        event.location = clamped
        return Unmanaged.passUnretained(event)
    }
}
