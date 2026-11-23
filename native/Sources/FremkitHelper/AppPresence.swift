import AppKit

/// Which of the helper's windows need it to be a regular application right now.
///
/// The helper is a menu bar application: no Dock icon, absent from ⌘Tab. A window the user works
/// in — the admin, the dashboard in a window — is reached like any other application's, so the
/// helper becomes a regular application while one is open, and goes back when the last one closes.
/// Each window says so for itself; with two of them, neither may decide alone.
final class AppPresence {
    private var holders = Set<String>()

    func hold(_ window: String) {
        holders.insert(window)
        NSApp.setActivationPolicy(.regular)
    }

    func release(_ window: String) {
        holders.remove(window)
        if holders.isEmpty { NSApp.setActivationPolicy(.accessory) }
    }
}
