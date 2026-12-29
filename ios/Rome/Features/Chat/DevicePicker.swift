import SwiftUI

/// The guardian's devices for the page an `@` opens, read as the dashboard's Devices
/// page reads them. One per workspace.
@MainActor
@Observable
final class ChatDevicesStore {
    @ObservationIgnored private let backend: RomeBackend
    /// Nil until read, and where the instance does not list them.
    private(set) var devices: [ChatDevice]?
    /// This phone's own id among them.
    var thisDevice: String? { backend.thisDeviceId }

    init(backend: RomeBackend) {
        self.backend = backend
    }

    /// Reads the devices, and again every 15 seconds, until cancelled. A read
    /// waits until the devices say whether they are online, so before the
    /// first one ends these are the server's last ones.
    func watch() async {
        if devices == nil {
            async let last = try? backend.lastDevices()
            async let now = try? backend.devices()
            // An empty last list may only mean that none was read.
            if let last = await last, !last.isEmpty { devices = last }
            if let now = await now { devices = now }
        } else if let now = try? await backend.devices() {
            devices = now
        }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled else { return }
            if let now = try? await backend.devices(), now != devices { devices = now }
        }
    }
}

/// The `@` just typed in one message field.
@MainActor
@Observable
final class DeviceMention {
    /// Its place in the field's view, in UTF-16 units; nil once the field is edited on.
    var at: Int?
    /// The page of devices is open for it.
    var choosing = false
}

/// The page an `@` just typed in a message field opens, to pick a device.
/// Cancel leaves the `@` as text.
struct DevicePicker: View {
    let store: ChatDevicesStore
    let onPick: (ChatDevice) -> Void
    @Environment(\.dismiss) private var dismiss
    /// The order the page opened with: a device that connects meanwhile never
    /// moves another under the finger.
    @State private var order: [String]

    init(store: ChatDevicesStore, onPick: @escaping (ChatDevice) -> Void) {
        self.store = store
        self.onPick = onPick
        _order = State(initialValue: ChatDevice.ordered(store.devices ?? [], thisDevice: store.thisDevice).map(\.id))
    }

    private var devices: [ChatDevice] {
        let place = { (device: ChatDevice) in order.firstIndex(of: device.id) ?? order.count }
        return (store.devices ?? []).sorted { place($0) < place($1) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(devices) { device in
                        Button {
                            onPick(device)
                            dismiss()
                        } label: { row(device) }
                            .buttonStyle(SoftPressStyle(shape: RoundedRectangle(cornerRadius: 14, style: .continuous), inset: 0))
                    }
                }
                .padding(.horizontal, 12)
            }
            .scrollBounceBehavior(.basedOnSize)
            .navigationTitle("Choose a device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .presentationBackground(Palette.sheet)
    }

    private func row(_ device: ChatDevice) -> some View {
        HStack(spacing: 14) {
            Image(systemName: device.symbol)
                .romeFont(16)
                .foregroundStyle(Palette.sub)
                .frame(width: 26, height: 22)
                .overlay(alignment: .bottomTrailing) {
                    Circle().fill(device.connected ? Palette.success : Palette.faint).frame(width: 7, height: 7)
                        .offset(x: 2, y: 2)
                }
                .accessibilityHidden(true)
            Text(verbatim: device.name).romeFont(16).foregroundStyle(Palette.fg).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 8)
            if let note = note(device) {
                Text(verbatim: note).romeFont(13).foregroundStyle(Palette.sub).lineLimit(1).layoutPriority(1)
            }
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 54)
        .contentShape(Rectangle())
    }

    /// This phone, or when a device that is not connected was last active.
    private func note(_ device: ChatDevice) -> String? {
        if device.isSelf(store.thisDevice) { return String(localized: "This device") }
        guard !device.connected, let at = RomeDate.parse(device.lastSeenAt) else { return nil }
        return RelativeTime.ago(at)
    }
}
