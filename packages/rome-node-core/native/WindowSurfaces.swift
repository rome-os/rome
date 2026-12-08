import Foundation

// AXWindow can name a sheet, a sibling document, or nothing at all for menus.
// A parent chain that reaches another document takes precedence over app focus.
struct WindowSurfaces<Node: Hashable> {
    let window: Node
    let menuBar: Node?
    let popups: [Node]
    let owns: (Node) -> Bool
    let parent: (Node) -> Node?
    let windowOf: (Node) -> Node?

    init(window: Node, menuBar: Node?, candidates: [Node], main: Node?, focused: Node?,
         owns: @escaping (Node) -> Bool, parent: @escaping (Node) -> Node?, windowOf: @escaping (Node) -> Node?,
         role: (Node) -> String?, modal: (Node) -> Bool, attached: Set<Node>, lists: Set<Node> = []) {
        self.window = window
        self.menuBar = menuBar.flatMap { owns($0) ? $0 : nil }
        self.owns = owns
        self.parent = parent
        self.windowOf = windowOf
        var seen = Set<Node>()
        popups = candidates.filter { node in
            guard seen.insert(node).inserted, owns(node), node != window else { return false }
            let isModal = modal(node)
            guard isModal || Self.isPopup(role(node)) || lists.contains(node) else { return false }
            for ancestor in Self.ancestry(node, parent: parent, owns: owns) {
                if ancestor == window || ancestor == menuBar { return true }
                if ancestor != node, role(ancestor) == "AXWindow", !modal(ancestor) { return false }
                if let root = windowOf(ancestor), root != node, role(root) == "AXWindow", !modal(root) {
                    return root == window
                }
            }
            if attached.contains(node) { return true }
            if isModal && role(node) == "AXWindow" { return true }
            if role(node) == "AXSheet" { return false }
            if let focused, focused != node, role(focused) == "AXWindow", !modal(focused) { return focused == window }
            return main == window || focused == window
        }
    }

    static func isPopup(_ role: String?) -> Bool {
        ["AXMenu", "AXSheet", "AXPopover"].contains(role)
    }

    static func ancestry(_ node: Node, parent: (Node) -> Node?, owns: (Node) -> Bool) -> [Node] {
        var path: [Node] = [], next: Node? = node
        while let item = next, path.count < 32, owns(item), !path.contains(item) {
            path.append(item)
            next = parent(item)
        }
        return path
    }

    func contains(_ node: Node) -> Bool {
        guard owns(node) else { return false }
        if node == window || node == menuBar || popups.contains(node) { return true }
        if let root = windowOf(node) {
            if root == window || popups.contains(root) { return true }
        }
        return Self.ancestry(node, parent: parent, owns: owns).contains {
            $0 == window || $0 == menuBar || popups.contains($0)
        }
    }

    // A sheet may be an AX descendant of the document it covers. Only count
    // ancestors on the hit surface when deciding which element receives a scroll.
    func scrollSurface(hit: Node?, target: Node) -> Node? {
        guard let hit, contains(hit), contains(target) else { return nil }
        let path = Self.ancestry(hit, parent: parent, owns: owns)
        guard let index = path.firstIndex(of: target) else { return nil }
        func isSurface(_ node: Node) -> Bool { node == window || node == menuBar || popups.contains(node) }
        guard !path[..<index].contains(where: isSurface) else { return nil }
        if let hitWindow = windowOf(hit), let targetWindow = windowOf(target), hitWindow != targetWindow {
            return nil
        }
        if let surface = path.first(where: isSurface) { return surface }
        return windowOf(hit).flatMap { isSurface($0) ? $0 : nil }
    }
}
