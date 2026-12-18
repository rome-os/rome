import SwiftUI

struct VaultPINSheet: View {
    let request: VaultGrant
    let reason: String?
    let grant: (VaultGrant, String) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @FocusState private var focused: Bool
    @State private var pin = ""
    @State private var busy = false
    @State private var failure: VaultFailure?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Label("Vault access", systemImage: "lock.fill")
                        .romeFont(20, .semibold)
                    if let reason, !reason.isEmpty {
                        Text(reason).romeFont(16).fixedSize(horizontal: false, vertical: true)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(request.names, id: \.self) { name in
                            Text(verbatim: name).romeFont(15, .semibold).monospaced()
                        }
                        Text("Access applies to all chats for \(request.ttlMinutes) min.")
                            .romeFont(14).foregroundStyle(Palette.sub)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 16))

                    Text("Vault PIN").romeFont(15, .medium)
                    pinField
                    if let failure {
                        Text(failure.message).romeFont(14).foregroundStyle(Palette.destructive)
                    }
                    Button(action: submit) {
                        Group {
                            if busy { ProgressView().tint(.white) }
                            else { Text("Allow for \(request.ttlMinutes) min").romeFont(16, .semibold) }
                        }
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(.white)
                        .background(Palette.primary, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .opacity(canSubmit ? 1 : 0.55)
                    .disabled(!canSubmit)
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 16)
                .frame(maxWidth: 500)
                .frame(maxWidth: .infinity)
            }
            .background(Palette.sheet)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(busy)
                }
            }
        }
        .interactiveDismissDisabled(busy)
        .onAppear { focused = true }
        .onDisappear { pin = "" }
        .onChange(of: phase) { _, next in if next != .active { pin = "" } }
        .task(id: failure) {
            if case .locked(let until?) = failure {
                try? await Task.sleep(for: .seconds(max(0, until.timeIntervalSinceNow)))
                if !Task.isCancelled { failure = nil }
            }
        }
    }

    private var canSubmit: Bool {
        !busy && failure?.blocksEntry != true && VaultGrant.accepts(pin)
    }

    private var pinField: some View {
        SecureField("Vault PIN", text: $pin)
            .keyboardType(.numberPad)
            .focused($focused)
            .disabled(busy || failure?.blocksEntry == true)
            .onChange(of: pin) { old, value in
                if value.utf8.count > 6 || !value.utf8.allSatisfy({ (48...57).contains($0) }) { pin = old }
            }
            .frame(height: 54)
            .overlay {
                HStack(spacing: 8) {
                    ForEach(0..<6, id: \.self) { index in
                        let active = focused && pin.count == index
                        RoundedRectangle(cornerRadius: 12)
                            .fill(Palette.elevated)
                            .overlay {
                                if index < pin.count { Circle().frame(width: 10, height: 10) }
                            }
                            .overlay {
                                RoundedRectangle(cornerRadius: 12)
                                    .stroke(active ? Palette.primary : Palette.hair, lineWidth: active ? 2 : 1)
                            }
                    }
                }
                .background(Palette.sheet)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            .privacySensitive()
            .accessibilityIdentifier("vault-pin")
    }

    private func submit() {
        guard canSubmit else { return }
        busy = true
        failure = nil
        Task { [pin] in
            do {
                try await grant(request, pin)
                dismiss()
            } catch {
                failure = error as? VaultFailure ?? .unavailable
                busy = false
                focused = failure?.blocksEntry != true
            }
        }
        pin = ""
    }
}

private extension VaultFailure {
    var blocksEntry: Bool {
        switch self {
        case .locked, .stale, .notSet, .forbidden: true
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
        case .unavailable: return String(localized: "Couldn't grant access. Check your connection and try again.")
        }
    }
}
