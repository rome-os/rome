import SwiftUI

struct VaultPINCard: View {
    let request: VaultGrant
    let reason: String?
    let submitting: Bool?
    let error: String?
    let grant: (VaultGrant, String) async throws -> Void
    let reject: () -> Void

    @Environment(\.offScreen) private var offScreen
    @FocusState private var focused: Bool
    @State private var pin = ""
    @State private var granting = false
    @State private var failure: VaultFailure?

    private var busy: Bool { granting || submitting != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Vault access", systemImage: "lock.fill")
                .romeFont(CardScale.caption, .medium)
                .foregroundStyle(Palette.primary)
            Text(verbatim: request.names.joined(separator: "\n"))
                .romeFont(CardScale.title, .semibold).monospaced()
                .fixedSize(horizontal: false, vertical: true)
            if let reason, !reason.isEmpty {
                Text(reason).romeFont(CardScale.body).fixedSize(horizontal: false, vertical: true)
            }
            Text("Access applies to all chats for \(request.ttlMinutes) min.")
                .romeFont(CardScale.caption).foregroundStyle(Palette.sub)
            Text("Vault PIN").romeFont(CardScale.caption, .medium)
            pinField
            if let message = failure?.message ?? error {
                Text(message).romeFont(CardScale.caption).foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 6) {
                Spacer(minLength: 0)
                Button {
                    clearEntry()
                    failure = nil
                    reject()
                } label: {
                    Text("Reject")
                        .foregroundStyle(Palette.sub)
                        .padding(.horizontal, 14)
                        .frame(minHeight: CardScale.actionHeight)
                        .contentShape(Capsule())
                }
                .disabled(busy)
                .accessibilityIdentifier("vault-reject")
                Button(action: submit) {
                    Text("Allow for \(request.ttlMinutes) min")
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .frame(minHeight: CardScale.actionHeight)
                        .background(Palette.primary, in: Capsule())
                }
                .opacity(canSubmit ? 1 : 0.5)
                .disabled(!canSubmit)
            }
            .romeFont(CardScale.actionFont, .medium)
            .buttonStyle(PressScaleStyle(scale: 0.97))
        }
        .fillsBubbleWidth()
        .cardPadding()
        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: Metrics.bigCardRadius, style: .continuous))
        .hairline(radius: Metrics.bigCardRadius)
        .padding(.top, 4)
        .onDisappear(perform: clearEntry)
        .onChange(of: offScreen) { _, hidden in
            if hidden { clearEntry() }
        }
        .onChange(of: failure) { _, error in
            if let error { focused = !offScreen && error != .unconfirmed && !error.blocksEntry }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            clearEntry()
        }
        .onChange(of: submitting) { _, decision in if decision != nil { pin = "" } }
        .task(id: failure) {
            if case .locked(let until?) = failure {
                try? await Task.sleep(for: .seconds(max(0, until.timeIntervalSinceNow)))
                if !Task.isCancelled { failure = nil }
            }
        }
    }

    private func clearEntry() {
        pin = ""
        focused = false
    }

    private var canSubmit: Bool {
        !offScreen && !busy && failure?.blocksEntry != true && VaultGrant.accepts(pin)
    }

    /// Never `privacySensitive()`: as the app leaves, iOS 26 swaps in a
    /// redacted copy of the field, and on the return both are there and take
    /// focus from each other, so the first tap is lost. Leaving the app
    /// clears the digits instead, before the app switcher's picture is taken.
    private var pinField: some View {
        SecureField("Vault PIN", text: $pin)
            .keyboardType(.numberPad)
            .focused($focused)
            .disabled(offScreen || busy || failure?.blocksEntry == true)
            .onChange(of: pin) { old, value in
                if value.utf8.count > 6 || !value.utf8.allSatisfy({ (48...57).contains($0) }) { pin = old }
            }
            .frame(height: 46)
            .overlay {
                HStack(spacing: 6) {
                    ForEach(0..<6, id: \.self) { index in
                        let active = focused && pin.count == index
                        RoundedRectangle(cornerRadius: 10)
                            .fill(Palette.fill)
                            .overlay {
                                if index < pin.count { Circle().frame(width: 10, height: 10) }
                            }
                            .overlay {
                                RoundedRectangle(cornerRadius: 10)
                                    .stroke(active ? Palette.primary : Palette.hair, lineWidth: active ? 2 : 1)
                            }
                    }
                }
                .background(Palette.elevated)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            .accessibilityIdentifier("vault-pin")
    }

    private func submit() {
        guard canSubmit else { return }
        granting = true
        failure = nil
        Task { [pin] in
            defer { granting = false }
            do {
                try await grant(request, pin)
                focused = false
            } catch {
                failure = error as? VaultFailure ?? .unavailable
            }
        }
        pin = ""
    }
}

private extension VaultFailure {
    var blocksEntry: Bool {
        switch self {
        case .locked, .stale, .forbidden: true
        default: false
        }
    }

    var message: String {
        switch self {
        case .wrong(let count?): return String(localized: "Incorrect PIN. Attempts left: \(count)")
        case .invalid, .wrong(nil): return String(localized: "Check your six-digit PIN and try again.")
        case .locked(let date?): return String(localized: "Vault locked. Try again at \(date.formatted(date: .omitted, time: .shortened)).")
        case .locked(nil): return String(localized: "Vault locked. Try again later.")
        case .notSet: return String(localized: "Set a vault PIN in Settings on the web first.")
        case .stale: return String(localized: "This request changed or was already answered.")
        case .forbidden: return String(localized: "Only the owner of this Rome can approve this")
        case .unconfirmed: return String(localized: "Could not confirm vault access. Check the approval before entering your PIN again.")
        case .unavailable: return String(localized: "Couldn't grant access. Check your connection and try again.")
        }
    }
}
