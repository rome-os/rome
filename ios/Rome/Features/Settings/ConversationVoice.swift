import AVFoundation
import SwiftUI

/// Plays a voice sample. A stand-in in tests.
@MainActor
protocol VoiceSamplePlaying: AnyObject {
    /// Plays the WAV; `done` runs once it has played or could not.
    func play(_ wav: Data, done: @escaping @MainActor (Bool) -> Void) -> Bool
    func stop()
}

/// The voice and speed a voice conversation speaks with, as Settings shows
/// and saves them, and the sample a pick plays. One save at a time, so an
/// older answer never replaces a newer pick. The web's `VoiceConversationRows`.
@MainActor
@Observable
final class ConversationVoiceModel {
    /// Nil until read.
    private(set) var speaking: VoiceSpeaking?
    private(set) var saving = false
    /// The settings could not be read or saved.
    private(set) var failed = false
    private(set) var sampleLoading = false
    private(set) var samplePlaying = false
    /// The last sample could not play.
    private(set) var sampleFailed = false

    @ObservationIgnored private let backend: RomeBackend
    @ObservationIgnored private let player: VoiceSamplePlaying
    @ObservationIgnored private let language: String
    /// The sample being fetched; a newer pick or Stop cancels it.
    @ObservationIgnored private var fetching: Task<Void, Never>?
    /// Samples heard in full, which play again without asking the provider.
    @ObservationIgnored private var heard: [VoiceSpeaking: Data] = [:]

    init(backend: RomeBackend, player: VoiceSamplePlaying = WAVSamplePlayer(), language: String = ConversationVoiceModel.appLanguage) {
        self.backend = backend
        self.player = player
        self.language = language
    }

    /// The sample speaks in the language the app shows.
    nonisolated static var appLanguage: String {
        (Bundle.main.preferredLocalizations.first ?? "en").hasPrefix("zh") ? "zh" : "en"
    }

    func load() async {
        do {
            speaking = try await backend.voiceSpeaking()
            failed = false
        } catch {
            failed = true
        }
    }

    /// A new voice or speed: saved, then heard.
    func pick(voice: String? = nil, speed: Double? = nil) async {
        guard var next = speaking, !saving else { return }
        if let voice { next.voice = voice }
        if let speed { next.speed = speed }
        guard next != speaking else { return }
        let before = speaking
        speaking = next
        saving = true
        play(next)
        do {
            speaking = try await backend.saveVoiceSpeaking(next)
            failed = false
        } catch {
            speaking = before
            failed = true
        }
        saving = false
    }

    /// The sample button: plays the current pick, or stops the one playing.
    func toggleSample() {
        if samplePlaying || sampleLoading {
            stopSample()
        } else if let speaking {
            play(speaking)
        }
    }

    func stopSample() {
        fetching?.cancel()
        fetching = nil
        player.stop()
        sampleLoading = false
        samplePlaying = false
    }

    private func play(_ pick: VoiceSpeaking) {
        stopSample()
        sampleFailed = false
        if let wav = heard[pick] {
            start(wav, pick: pick)
            return
        }
        sampleLoading = true
        fetching = Task { [weak self, backend, language] in
            let wav = try? await backend.voiceSample(pick, language: language)
            guard let self, !Task.isCancelled else { return }
            self.sampleLoading = false
            guard let wav else {
                self.sampleFailed = true
                return
            }
            self.start(wav, pick: pick)
        }
    }

    private func start(_ wav: Data, pick: VoiceSpeaking) {
        samplePlaying = player.play(wav) { [weak self] played in
            guard let self else { return }
            self.samplePlaying = false
            if played { self.heard[pick] = wav } else { self.sampleFailed = true }
        }
        if !samplePlaying { sampleFailed = true }
    }

    /// The line under the rows: what they do, or what went wrong.
    var status: String {
        if failed { return String(localized: "Failed to load voice conversation settings") }
        if sampleFailed { return String(localized: "This voice couldn't play. Try again.") }
        return String(localized: "Rome speaks in this voice in a voice conversation, on the web and on iPhone. Picking one plays a sample.")
    }
}

/// Plays a sample with `AVAudioPlayer`. The instance streams the WAV as it
/// is spoken, so its header leaves the sizes unknown: they are filled in
/// from the bytes that came.
@MainActor
final class WAVSamplePlayer: NSObject, VoiceSamplePlaying, AVAudioPlayerDelegate {
    private var player: AVAudioPlayer?
    private var done: (@MainActor (Bool) -> Void)?
    /// The sample made the audio session active, so it lets it go after,
    /// and other audio the sample stopped resumes.
    private var activated = false

    func play(_ wav: Data, done: @escaping @MainActor (Bool) -> Void) -> Bool {
        stop()
        let session = AVAudioSession.sharedInstance()
        // A running voice conversation holds the session for the microphone:
        // the sample plays within it rather than taking it over. Otherwise the
        // sample takes the session, whatever category a past conversation left.
        if !conversationRuns {
            try? session.setCategory(.playback, mode: .spokenAudio)
            activated = (try? session.setActive(true)) != nil
        }
        guard let player = try? AVAudioPlayer(data: Self.sized(wav)) else {
            release()
            return false
        }
        player.delegate = self
        self.player = player
        self.done = done
        return player.play()
    }

    func stop() {
        player?.stop()
        player = nil
        done = nil
        release()
    }

    private func release() {
        guard activated else { return }
        activated = false
        // Not while a voice conversation holds the session for the microphone.
        guard !conversationRuns else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// A voice conversation runs: its controller answers the Lock Screen's buttons while it does.
    private var conversationRuns: Bool { VoiceConversationRemote.shared.current != nil }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        MainActor.assumeIsolated { finish(flag) }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        MainActor.assumeIsolated { finish(false) }
    }

    private func finish(_ played: Bool) {
        let done = done
        self.done = nil
        player = nil
        release()
        done?(played)
    }

    /// The WAV with its RIFF and data sizes set to the bytes it holds.
    nonisolated static func sized(_ wav: Data) -> Data {
        let header = 44
        guard wav.count > header, wav.prefix(4) == Data("RIFF".utf8), wav[wav.startIndex + 36 ..< wav.startIndex + 40] == Data("data".utf8) else { return wav }
        var fixed = Data(wav)
        func write(_ value: Int, at offset: Int) {
            var little = UInt32(clamping: value).littleEndian
            withUnsafeBytes(of: &little) { fixed.replaceSubrange(offset ..< offset + 4, with: $0) }
        }
        write(fixed.count - 8, at: 4)
        write(fixed.count - header, at: 40)
        return fixed
    }
}

/// Settings' Voice group, as the web keeps voice input and voice
/// conversations together: the voice input rows first, then, where a voice
/// conversation is offered to the guardian, its voice with a sample button,
/// and its speed.
struct VoiceSettingsGroup<Input: View>: View {
    /// The voice conversation's voice and speed show: the guardian's, where offered.
    let speaks: Bool
    @ViewBuilder let input: () -> Input
    @State private var model: ConversationVoiceModel

    init(backend: RomeBackend, speaks: Bool, @ViewBuilder input: @escaping () -> Input) {
        self.speaks = speaks
        self.input = input
        _model = State(initialValue: ConversationVoiceModel(backend: backend))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SettingsGroup(header: "Voice") {
                input()
                if speaks { conversationRows }
            }
            if speaks {
                Text(verbatim: model.status)
                    .romeFont(13)
                    .foregroundStyle(model.failed || model.sampleFailed ? Palette.destructive : Palette.sub)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .task(id: speaks) { if speaks { await model.load() } }
        .onDisappear { model.stopSample() }
    }

    @ViewBuilder
    private var conversationRows: some View {
        SettingsRow(systemImage: "waveform", title: "Conversation voice") {
            HStack(spacing: 4) {
                sampleButton
                Menu {
                    ForEach(VoiceSpeaking.voices, id: \.self) { voice in
                        Button {
                            Task { await model.pick(voice: voice) }
                        } label: {
                            if voice == model.speaking?.voice {
                                Label(voice, systemImage: "checkmark")
                            } else {
                                Text(verbatim: voice)
                            }
                            Text(verbatim: VoiceSpeaking.describe(voice))
                        }
                    }
                } label: {
                    menuLabel(model.speaking?.voice ?? "")
                }
                .disabled(model.speaking == nil || model.saving)
                .accessibilityLabel("Conversation voice")
                .accessibilityValue(Text(verbatim: model.speaking?.voice ?? ""))
                .accessibilityIdentifier("conversation-voice")
            }
        }
        SettingsRow(systemImage: "gauge.with.dots.needle.50percent", title: "Conversation speed", last: true) {
            Menu {
                Picker("Conversation speed", selection: Binding(
                    get: { model.speaking?.speed ?? 1 },
                    set: { speed in Task { await model.pick(speed: speed) } }
                )) {
                    ForEach(VoiceSpeaking.speeds, id: \.self) { speed in
                        Text(verbatim: VoiceSpeaking.speedText(speed)).tag(speed)
                    }
                }
            } label: {
                menuLabel(model.speaking.map { VoiceSpeaking.speedText($0.speed) } ?? "")
            }
            .disabled(model.speaking == nil || model.saving)
            .accessibilityLabel("Conversation speed")
            .accessibilityValue(Text(verbatim: model.speaking.map { VoiceSpeaking.speedText($0.speed) } ?? ""))
            .accessibilityIdentifier("conversation-speed")
        }
    }

    /// Play, a spinner while the sample comes, then Stop while it plays.
    private var sampleButton: some View {
        Button { model.toggleSample() } label: {
            Group {
                if model.sampleLoading {
                    Spinner(size: 14, color: Palette.fg)
                } else {
                    Image(systemName: model.samplePlaying ? "stop.fill" : "play.fill")
                        .romeFont(13, .semibold)
                        .foregroundStyle(Palette.fg)
                }
            }
            .frame(width: 32, height: 32)
            .background(model.samplePlaying || model.sampleLoading ? Palette.fillStrong : Color.clear, in: Circle())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressScaleStyle())
        .disabled(model.speaking == nil)
        .accessibilityLabel(model.sampleLoading ? Text("Loading the sample") : model.samplePlaying ? Text("Stop the sample") : Text("Play a sample"))
        .accessibilityIdentifier("conversation-voice-sample")
    }

    private func menuLabel(_ value: String) -> some View {
        HStack(spacing: 6) {
            Text(verbatim: value)
                .romeFont(17)
                .foregroundStyle(Palette.sub)
                .lineLimit(1)
            Image(systemName: "chevron.up.chevron.down")
                .romeFont(12, .semibold)
                .foregroundStyle(Palette.sub)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}
