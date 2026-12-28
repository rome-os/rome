import SwiftUI

/// The guardian's devices for the `@` menu, read as the dashboard's Devices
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

/// The `@` being typed in one message field, and the devices picked there.
@MainActor
@Observable
final class DeviceMention {
    private(set) var token: DeviceMentions.Token?
    @ObservationIgnored private(set) var picked: [PickedDevice] = []
    /// The order the menu opened with: a device that connects meanwhile never
    /// moves another under the finger.
    @ObservationIgnored private var order: [String]?

    func cursorMoved(in text: String, to cursor: Int?) {
        let next = cursor.flatMap { DeviceMentions.token(in: text, cursor: $0, picked: picked) }
        if next == nil { order = nil }
        if next != token { token = next }
    }

    /// The devices whose name holds what follows the `@`; none closes the menu.
    func matches(_ store: ChatDevicesStore) -> [ChatDevice] {
        guard let token, let devices = store.devices else { return [] }
        let order = order ?? ChatDevice.ordered(devices, thisDevice: store.thisDevice).map(\.id)
        self.order = order
        let place = { (device: ChatDevice) in order.firstIndex(of: device.id) ?? order.count }
        return devices
            .filter { token.query.isEmpty || $0.name.localizedCaseInsensitiveContains(token.query) }
            .sorted { place($0) < place($1) }
    }

    /// The draft for what the field now shows. The devices the draft names are
    /// kept, so a name broken by an edit is its device again once it is whole.
    func draft(for shown: String, replacing draft: String) -> String {
        for device in DeviceMentions.shown(draft).picked {
            picked.removeAll { $0.label == device.label }
            picked.append(device)
        }
        return DeviceMentions.linked(shown, picked: picked)
    }

    /// Puts the device's name in the field `text` in place of the `@` being typed.
    func pick(_ device: ChatDevice, in text: String, handle: ComposerTextHandle) {
        guard let token else { return }
        // Devices whose names are gone from the text free theirs.
        picked.removeAll { !text.contains("@\($0.label)") }
        let label = DeviceMentions.label(name: device.name, id: device.id, picked: picked)
        picked.removeAll { $0.label == label }
        picked.append(PickedDevice(id: device.id, label: label))
        let range = NSRange(location: token.start, length: 1 + (token.query as NSString).length)
        let rest = (text as NSString).substring(from: min(NSMaxRange(range), (text as NSString).length))
        self.token = nil
        order = nil
        _ = handle.type("@\(label)\(rest.first?.isWhitespace == true ? "" : " ")", replacing: range, in: text)
    }
}

/// The devices an `@` in the message field offers, over the field. Drawn here,
/// not a system menu, so the keyboard stays and typing goes on narrowing it.
struct DeviceMentionPanel: View {
    let devices: [ChatDevice]
    let thisDevice: String?
    let maxHeight: CGFloat
    let onPick: (ChatDevice) -> Void
    private static let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)

    var body: some View {
        ViewThatFits(in: .vertical) {
            list
            ScrollView { list }.scrollBounceBehavior(.basedOnSize)
        }
        .frame(width: 300)
        .frame(maxHeight: maxHeight, alignment: .bottom)
        .fixedSize(horizontal: false, vertical: true)
        .clipShape(Self.shape)
        .glassSurface(Self.shape, frost: 0.8)
        .overlay(Self.shape.strokeBorder(Palette.hair, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.14), radius: 22, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("device-mention")
    }

    private var list: some View {
        VStack(spacing: 0) {
            ForEach(devices) { device in
                Button { onPick(device) } label: { row(device) }
                    .buttonStyle(SoftPressStyle(shape: RoundedRectangle(cornerRadius: 14, style: .continuous), inset: 0))
            }
        }
        .padding(6)
    }

    private func row(_ device: ChatDevice) -> some View {
        HStack(spacing: 10) {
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
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    /// This phone, or when a device that is not connected was last active.
    private func note(_ device: ChatDevice) -> String? {
        if device.isSelf(thisDevice) { return String(localized: "This device") }
        guard !device.connected, let at = RomeDate.parse(device.lastSeenAt) else { return nil }
        return RelativeTime.ago(at)
    }
}
