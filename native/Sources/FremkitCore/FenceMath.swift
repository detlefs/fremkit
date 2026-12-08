import CoreGraphics
import Foundation

/// Geometry of the mouse fence that keeps the pointer off the Edge display.
public enum FenceMath {
    /// Returns where the cursor should be pushed back to, or nil when it is already outside `edge`.
    ///
    /// - Parameters:
    ///   - p: the cursor position reported by the event tap.
    ///   - edge: global bounds of the Edge display.
    ///   - last: last known position outside `edge`, if any.
    ///   - safe: a rectangle known to be on a real display (the main display bounds). It is the
    ///     landing zone when `last` is unusable: the Edge is not necessarily adjacent to any
    ///     other display, so a point "just outside" it can belong to no display at all, and
    ///     `CGWarpMouseCursorPosition` would then clamp the cursor straight back onto the Edge.
    public static func clamp(_ p: CGPoint, edge: CGRect, last: CGPoint?, safe: CGRect) -> CGPoint? {
        guard edge.contains(p) else { return nil }
        if let last, !edge.contains(last) { return last }
        return projectOutside(p, edge: edge, safe: safe)
    }

    /// How far from the point it was pushed back to a pointer may show up again before the push
    /// counts as not having taken. One mouse event moves a few points, a fast flick a few dozen.
    public static let missedPushDistance: CGFloat = 120

    /**
     Whether a pointer seen at `p` cannot have started from `pushedTo`, the point the fence last
     sent it to: the push did not take, and the pointer is still where it was.

     It happened on a real Mac: every move landed deep inside the Edge, every push sent the pointer
     back under it, and the next move landed deep inside again. The pointer stayed on the panel
     while the system reported it under, and the mouse seemed frozen.
     */
    public static func missedPush(_ p: CGPoint, pushedTo: CGPoint?) -> Bool {
        guard let pushedTo else { return false }
        return hypot(p.x - pushedTo.x, p.y - pushedTo.y) > missedPushDistance
    }

    /**
     Where a resting cursor should be pushed back to, or nil when there is nothing to do.

     The event tap only ever sees movement, and a cursor can arrive on the Edge without any: an
     application warping it there (`CGWarpMouseCursorPosition` posts no event), a tap the system
     disabled for a moment, a display rearranged under a pointer that was not moving. Once it is
     there, a click or a scroll that moves nothing lands on the dashboard, and the user is left
     pressing buttons they cannot see.

     - Parameters:
       - cursor: the pointer's real position, or nil when it could not be read.
       - edge: the Edge display's bounds, or nil when there is no Edge display.
       - last: the last position seen outside `edge`, which may be stale; see `usableLast`.
       - displays: the bounds of every active display, the Edge included.
       - driven: true while a touch gesture owns the cursor on purpose. The driver warps the
         pointer onto the panel for the duration of a gesture and puts it back itself; pushing it
         away in the meantime would fight the finger.
     */
    public static func patrol(cursor: CGPoint?, edge: CGRect?, last: CGPoint?, displays: [CGRect],
                              safe: CGRect, driven: Bool) -> CGPoint? {
        guard !driven, let cursor, let edge else { return nil }
        return clamp(cursor, edge: edge, last: usableLast(last, edge: edge, displays: displays), safe: safe)
    }

    /**
     `last`, if the pointer can still be sent there, or nil.

     The last position outside the Edge outlives a display rearrangement: the display it was on
     may be gone or elsewhere. Warping the cursor to a point on no display makes the system clamp
     it to the nearest one, which can be the Edge itself, and the patrol would then push it back
     to the same point five times a second for ever. A point counts only when it lies on an active
     display other than the Edge; with no display list at all, it does not.
     */
    public static func usableLast(_ last: CGPoint?, edge: CGRect, displays: [CGRect]) -> CGPoint? {
        guard let last, !edge.contains(last), displays.contains(where: { $0.contains(last) }) else { return nil }
        return last
    }

    /// Projects a point one point outside the nearest side of `edge`, or onto the centre of
    /// `safe` when that projection would land on no display.
    private static func projectOutside(_ p: CGPoint, edge: CGRect, safe: CGRect) -> CGPoint {
        let toLeft = p.x - edge.minX
        let toRight = edge.maxX - p.x
        let toTop = p.y - edge.minY
        let toBottom = edge.maxY - p.y
        let nearest = min(toLeft, toRight, toTop, toBottom)
        // Exactly in a corner two distances tie; `switch` takes the first matching case, so the
        // order below is the tie-break: left, then right, then top, then bottom.
        let projected: CGPoint
        switch nearest {
        case toLeft: projected = CGPoint(x: edge.minX - 1, y: p.y)
        case toRight: projected = CGPoint(x: edge.maxX + 1, y: p.y)
        case toTop: projected = CGPoint(x: p.x, y: edge.minY - 1)
        default: projected = CGPoint(x: p.x, y: edge.maxY + 1)
        }
        guard safe.contains(projected) else { return CGPoint(x: safe.midX, y: safe.midY) }
        return projected
    }
}
