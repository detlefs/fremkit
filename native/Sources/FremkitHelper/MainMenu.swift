import AppKit
import FremkitCore

/// The menu bar the helper has while one of its windows makes it a regular application.
///
/// It exists for its key equivalents: an application menu, an Edit menu whose standard selectors
/// reach the first responder (the web view), and a Window menu. What ⌘Q, ⌘H and ⌘R do depends on
/// the window in front, which this does not know: the `AppDelegate` decides through the closures.
final class MainMenu: NSObject, NSMenuItemValidation {
    /// ⌘R: reload the page of the window in front.
    var onReload: (() -> Void)?
    /// ⌘Q.
    var onQuit: (() -> Void)?
    /// ⌘H.
    var onHide: (() -> Void)?
    /// What ⌘Q would do right now, as the item's title: it does not always quit.
    var quitTitle: (() -> String)?

    private let quitItem = NSMenuItem()

    /// Builds the menu once; a second call is a no-op.
    func installIfNeeded() {
        guard NSApp.mainMenu == nil else { return }
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        // The targets are explicit: this object is not in the responder chain, so a nil target
        // would send the action up it and find nobody.
        let hide = NSMenuItem(title: L10n.string(.menuHideFremkit), action: #selector(hide), keyEquivalent: "h")
        hide.target = self
        appMenu.addItem(hide)
        quitItem.title = L10n.string(.menuQuitFremkit)
        quitItem.action = #selector(quit)
        quitItem.keyEquivalent = "q"
        quitItem.target = self
        appMenu.addItem(quitItem)
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: L10n.string(.menuEdit))
        edit.addItem(withTitle: L10n.string(.menuUndo), action: Selector(("undo:")), keyEquivalent: "z")
        let redo = NSMenuItem(title: L10n.string(.menuRedo), action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(redo)
        edit.addItem(.separator())
        edit.addItem(withTitle: L10n.string(.menuCut), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: L10n.string(.menuCopy), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: L10n.string(.menuPaste), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: L10n.string(.menuSelectAll), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: L10n.string(.menuWindow))
        windowMenu.addItem(withTitle: L10n.string(.menuClose), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: L10n.string(.menuMinimize), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(.separator())
        // Cmd+R, because a web view with no chrome has no other way to be reloaded by hand.
        let reload = NSMenuItem(title: L10n.string(.menuReload), action: #selector(reload), keyEquivalent: "r")
        reload.target = self
        windowMenu.addItem(reload)
        windowItem.submenu = windowMenu
        main.addItem(windowItem)

        NSApp.mainMenu = main
    }

    /// Asked before the menu is drawn and before a key equivalent fires: the moment to say what
    /// ⌘Q does for the window in front.
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem === quitItem {
            menuItem.title = quitTitle?() ?? L10n.string(.menuQuitFremkit)
        }
        return true
    }

    @objc private func reload() { onReload?() }
    @objc private func quit() { onQuit?() }
    @objc private func hide() { onHide?() }
}
