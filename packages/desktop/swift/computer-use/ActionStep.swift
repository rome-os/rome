import Foundation

enum ScrollDirection: String, Decodable {
    case up, down, left, right

    var isHorizontal: Bool { self == .left || self == .right }
}

struct PageScroll {
    static let accessibilityActions: [String: ScrollDirection] = [
        "AXScrollDownByPage": .down, "AXScrollUpByPage": .up,
        "AXScrollLeftByPage": .left, "AXScrollRightByPage": .right,
    ]
    enum Target { case point(CGPoint), element(Int) }

    let direction: ScrollDirection
    let pages: Int
    let target: Target

    func run(resolve: (Target) throws -> (CGPoint, CGSize), send: (WindowInput) throws -> Void) throws {
        for _ in 0..<pages {
            let (point, viewport) = try resolve(target)
            try send(WindowInput(scrollAt: point, direction: direction, viewport: viewport))
        }
    }
}

enum ActionStep: Decodable {
    case input(WindowInput)
    case element(Int, String, Request.Value?, native: Bool)
    case scroll(PageScroll)

    struct Fields: Decodable {
        let type: String?
        let action: String?
        let element: Int?
        let value: Request.Value?
        let x, y, toX, toY: Double?
        let button, key, text: String?
        let clickCount, steps, pages: Int?
        let modifiers: [String]?
        let direction: ScrollDirection?
    }

    init(from decoder: Decoder) throws {
        let args = try Fields(from: decoder)
        let fields = try decoder.container(keyedBy: Request.Field.self)
        guard try !fields.allKeys.contains(where: { try fields.decodeNil(forKey: $0) }) else { throw Failure("invalid_request") }
        let keys = Set(fields.allKeys.map(\.stringValue))
        func only(_ allowed: String...) throws {
            guard keys.subtracting(["type"]).isSubset(of: allowed) else { throw Failure("invalid_request") }
        }
        if let id = args.element, !(1...9_007_199_254_740_991).contains(id) { throw Failure("invalid_request") }
        switch args.type {
        case "perform":
            try only("element", "action")
            guard let id = args.element, let action = args.action, (1...256).contains(action.utf8.count) else { throw Failure("invalid_request") }
            self = .element(id, action, nil, native: true)
        case "click" where args.element != nil:
            try only("element")
            self = .element(args.element!, "click", nil, native: false)
        case "set_value":
            try only("element", "value")
            guard let id = args.element, let value = args.value else { throw Failure("invalid_request") }
            self = .element(id, "set_value", value, native: false)
        case "scroll":
            guard let direction = args.direction, let pages = args.pages, (1...10).contains(pages) else { throw Failure("invalid_request") }
            if let element = args.element {
                try only("element", "pages", "direction")
                self = .scroll(PageScroll(direction: direction, pages: pages, target: .element(element)))
            } else {
                try only("x", "y", "pages", "direction")
                guard let x = args.x, let y = args.y else { throw Failure("invalid_request") }
                self = .scroll(PageScroll(direction: direction, pages: pages, target: .point(CGPoint(x: x, y: y))))
            }
        default:
            switch args.type {
            case "click": try only("x", "y", "button", "clickCount", "modifiers")
            case "drag": try only("x", "y", "toX", "toY", "steps", "button", "modifiers")
            case "type_text": try only("text")
            case "key_press": try only("key")
            default: throw Failure("invalid_request")
            }
            guard let input = try WindowInput(action: args.type!, args: args) else { throw Failure("invalid_request") }
            self = .input(input)
        }
    }

    /// Graphemes of keyboard input the step queues in the target app, or nil when it sends none.
    var queuedKeys: Int? {
        guard case .input(let input) = self else { return nil }
        switch input.operation {
        case .text(let text): return text.count
        case .key: return 1
        case .click, .drag, .scroll: return nil
        }
    }

    /// Whether the step can move keyboard focus before earlier keys reach the old target.
    var movesFocus: Bool {
        switch self {
        case .element: return true
        case .scroll: return false
        case .input(let input):
            switch input.operation {
            case .click: return true
            case .key: return !input.flags.isEmpty
            case .drag, .scroll, .text: return false
            }
        }
    }

    /// Tracks queued keyboard input across steps until a focus-moving step drains it.
    /// Keys are posted asynchronously, while an AX action runs at once and can move focus mid-text.
    struct KeyDrain {
        private(set) var pendingKeys = 0

        /// How long to let earlier posted keys drain before `step`, or nil when it need not wait.
        mutating func delay(before step: ActionStep) -> TimeInterval? {
            let wait: TimeInterval?
            if pendingKeys > 0, step.movesFocus {
                wait = min(0.25, 0.04 + Double(pendingKeys) * 0.004)
                pendingKeys = 0
            } else {
                wait = nil
            }
            if let keys = step.queuedKeys {
                pendingKeys += keys
            }
            return wait
        }
    }

    static func run(_ steps: [Self], execute: (Self) throws -> Void) throws {
        for (index, step) in steps.enumerated() {
            do { try execute(step) }
            catch var failure as Failure {
                failure.completedSteps = index
                throw failure
            }
        }
    }
}

func waitForWindow<Value: Equatable>(beforeObservationBy actionDeadline: TimeInterval = .infinity, screenshot: Bool = false,
                                     now: () -> TimeInterval, sleep: (TimeInterval) -> Void,
                                     sample: (TimeInterval) throws -> Value?) rethrows -> Bool {
    // A screenshot can spend three seconds finding the window and three seconds capturing it, after the AX read.
    let observationReserve: TimeInterval = (screenshot ? 7 : 1) + Windows.appLookupSeconds
    let deadline = min(now() + 5, actionDeadline - observationReserve)
    var changed = now()
    var previous: Value?
    while now() < deadline {
        let value = try sample(deadline)
        let time = now()
        if time > deadline { return false }
        if let value, value == previous, time - changed >= 0.3 { return true }
        if value == nil || value != previous { changed = time }
        previous = value
        sleep(min(0.1, max(0, deadline - time)))
    }
    return false
}
