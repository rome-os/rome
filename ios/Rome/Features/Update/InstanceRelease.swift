import Foundation
import Observation

/// The release the open instance runs, as its own `GET /build-info` says it.
/// Rome Cloud is not on the way, so it answers whenever the instance does.
/// The workspace reads it once when the instance opens and keeps it on this
/// phone, so a feature that checks the release has it without a request, on
/// a cold launch too. The release changes only when the instance restarts,
/// and a restart drops the live socket, so the workspace reads it again each
/// time the socket comes back, and after an update the app waited on.
@MainActor
@Observable
final class InstanceRelease {
    static let prefix = "instanceRelease."

    /// What `/build-info` answered.
    enum Answer: Equatable {
        /// A release, such as "1.1.238".
        case release(String)
        /// A build that is not a release, such as a source run. `UpdateGate`
        /// never holds it against the instance, and neither does a feature.
        case unversioned

        init(_ version: String?) {
            let text = version?.trimmingCharacters(in: .whitespaces) ?? ""
            self = UpdateGate.isVersion(text) ? .release(text) : .unversioned
        }

        /// The release; nil for a build that is not one.
        var version: String? {
            if case .release(let version) = self { return version }
            return nil
        }

        /// Whether it is at or above a feature's own release.
        func supports(_ minimum: String) -> Bool {
            UpdateGate.isSupported(version, minimum: minimum)
        }

        /// As kept on this phone: the release, or empty for a build that is not one.
        var kept: String { version ?? "" }
    }

    /// The last answer, this launch or an earlier one; nil until one came.
    private(set) var answer: Answer?

    @ObservationIgnored private let backend: RomeBackend
    /// Where the answer is kept; nil keeps it in memory only.
    @ObservationIgnored private let key: String?
    @ObservationIgnored private let defaults: UserDefaults
    /// The read under way: reads asked for meanwhile wait for it.
    @ObservationIgnored private var reading: Task<Result<Answer, Error>, Never>?

    /// `host`: the instance the answer is kept for; nil keeps nothing on the phone.
    init(backend: RomeBackend, host: String?, defaults: UserDefaults = .standard) {
        self.backend = backend
        self.defaults = defaults
        key = host.map { Self.prefix + $0 }
        if let key, let kept = defaults.string(forKey: key) { answer = Answer(kept) }
    }

    /// Asks the instance again. A read that fails keeps the last answer, and throws.
    @discardableResult
    func refresh() async throws -> Answer {
        let task = reading ?? Task { [backend] in
            do {
                return .success(Answer(try await backend.buildInfo().version))
            } catch {
                return .failure(error)
            }
        }
        reading = task
        let result = await task.value
        if reading == task { reading = nil }
        let answer = try result.get()
        self.answer = answer
        // Kept only while the account that read it is signed in.
        if let key, backend.account.isCurrent { defaults.set(answer.kept, forKey: key) }
        return answer
    }

    /// Whether the instance is at or above a feature's own release. A kept
    /// answer below it is asked again first, since the instance may have
    /// been updated since. Throws when the instance has to be asked and
    /// cannot answer.
    func supports(_ minimum: String) async throws -> Bool {
        if let answer, answer.supports(minimum) { return true }
        return try await refresh().supports(minimum)
    }

    /// Sign-out, or another account.
    static func removeAll(defaults: UserDefaults = .standard) {
        defaults.removeKeys(prefix: prefix)
    }
}
