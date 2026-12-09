import ApplicationServices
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
    private let role: (Node) -> String?

    init(window: Node, menuBar: Node?, candidates: [Node], main: Node?, focused: Node?,
         owns: @escaping (Node) -> Bool, parent: @escaping (Node) -> Node?, windowOf: @escaping (Node) -> Node?,
         role: @escaping (Node) -> String?, modal: (Node) -> Bool, attached: Set<Node>, lists: Set<Node> = []) {
        self.window = window
        self.menuBar = menuBar.flatMap { owns($0) ? $0 : nil }
        self.role = role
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

    private func isSurface(_ node: Node) -> Bool {
        node == window || node == menuBar || popups.contains(node)
    }

    func scrollPath(_ node: Node) -> ArraySlice<Node> {
        let ancestors = Self.ancestry(node, parent: parent, owns: owns)
        let boundary = ancestors.firstIndex(where: isSurface)
        let path = ancestors.prefix(boundary.map { $0 + 1 } ?? ancestors.count)
        guard !popups.isEmpty, let popup = windowOf(node), popups.contains(popup),
              !path.contains(where: popups.contains) else { return path }
        // Embedded sheets can own a hit through AXWindow while AXParent leads back into the document.
        let inside = path.prefix { ancestor in
            ancestor != window && ancestor != menuBar && (ancestor == node || (windowOf(ancestor) ?? popup) == popup)
        }
        return inside + [popup]
    }

    private func clippedFrame(_ path: ArraySlice<Node>, bounds: (Node) -> CGRect?) throws -> CGRect {
        guard let first = path.first, var frame = bounds(first) else { throw Failure("element_unavailable") }
        for ancestor in path.dropFirst() where isSurface(ancestor) || role(ancestor) == kAXScrollAreaRole {
            guard let clip = bounds(ancestor) else {
                if popups.contains(ancestor) { throw Failure("element_unavailable") }
                continue
            }
            let visible = frame.intersection(clip)
            if !visible.isEmpty { frame = visible }
        }
        return frame
    }

    static func scrollTarget(_ target: PageScroll.Target, windowFrame: CGRect, element: (Int) throws -> (Self, Node),
                             hitAt: (CGPoint) -> (AXError, Node?), surfaceAt: (CGPoint, Node?) throws -> (Self, CGRect),
                             bounds: (Node) -> CGRect?, scrollable: (Node) throws -> Bool) throws -> (CGPoint, CGSize) {
        let anchor: CGPoint
        let targetNode: Node?
        switch target {
        case .point(let local):
            anchor = CGPoint(x: windowFrame.minX + local.x, y: windowFrame.minY + local.y)
            targetNode = nil
        case .element(let ref):
            let (scope, node) = try element(ref)
            targetNode = node
            let path = scope.scrollPath(node)
            var visible = try scope.clippedFrame(path, bounds: bounds)
            if let root = path.last, !scope.popups.contains(root) { visible = visible.intersection(windowFrame) }
            guard validBounds(visible) else { throw Failure("element_unavailable") }
            anchor = CGPoint(x: visible.midX, y: visible.midY)
        }
        var (status, hit) = hitAt(anchor)
        let retry = targetNode == nil && status == .cannotComplete
        if retry { (status, hit) = hitAt(anchor) }
        let (scope, surface) = try surfaceAt(anchor, status == .success ? hit : nil)
        guard status == .success, let hit else {
            guard targetNode == nil, !retry, status == .noValue || status == .notImplemented || status == .success,
                  validBounds(surface), surface.contains(anchor) else { throw Failure("element_unavailable") }
            return (anchor, surface.size)
        }
        guard scope.contains(hit) else { throw Failure("element_unavailable") }
        if let targetNode, scope.scrollSurface(hit: hit, target: targetNode) == nil { throw Failure("window_occluded") }

        let path = scope.scrollPath(hit)
        let viewport: CGRect
        if let area = try path.firstIndex(where: scrollable) ?? path.lastIndex(where: scope.popups.contains) {
            viewport = try scope.clippedFrame(path[area...], bounds: bounds).intersection(surface)
        } else {
            viewport = surface
        }
        guard validBounds(viewport), viewport.contains(anchor) else { throw Failure("element_unavailable") }
        return (anchor, viewport.size)
    }

    // A sheet may be an AX descendant of the document it covers. Only count
    // ancestors on the hit surface when deciding which element receives a scroll.
    func scrollSurface(hit: Node?, target: Node) -> Node? {
        guard let hit, contains(hit), contains(target) else { return nil }
        let path = scrollPath(hit)
        guard path.contains(target) else { return nil }
        if let hitWindow = windowOf(hit), hitWindow != target, let targetWindow = windowOf(target), hitWindow != targetWindow {
            return nil
        }
        if let surface = path.first(where: isSurface) { return surface }
        return windowOf(hit).flatMap { isSurface($0) ? $0 : nil }
    }
}
