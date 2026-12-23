import Foundation

/// State a stub `URLProtocol` shares with the test that sets it. URLSession
/// calls the stub on threads of its own, also for requests a finished test
/// left running, so an unguarded dictionary is read while the next test
/// writes it, which crashes the test app.
@dynamicMemberLookup
final class Guarded<State>: @unchecked Sendable {
    private let lock = NSLock()
    private var state: State

    init(_ state: State) { self.state = state }

    func withLock<Result>(_ body: (inout State) -> Result) -> Result {
        lock.withLock { body(&state) }
    }

    subscript<Value>(dynamicMember path: WritableKeyPath<State, Value>) -> Value {
        get { withLock { $0[keyPath: path] } }
        set { withLock { $0[keyPath: path] = newValue } }
    }
}
