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
    /// The voice of the sample loading, playing or last played.
    private(set) var sampleVoice: String?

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

    /// Counts each pick as it starts and as its save ends, so a read on its
    /// way meanwhile, whose answer is older, is dropped. The Settings row and
    /// the Voice page share this model, so a pick can come while one reads.
    @ObservationIgnored private var changes = 0

    func load() async {
        let before = changes
        do {
            let read = try await backend.voiceSpeaking()
            guard changes == before else { return }
            speaking = read
            failed = false
        } catch {
            guard changes == before else { return }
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
        changes += 1
        play(next)
        do {
            speaking = try await backend.saveVoiceSpeaking(next)
            failed = false
        } catch {
            speaking = before
            failed = true
        }
        saving = false
        changes += 1
    }

    /// A voice's sample button: plays that voice at the picked speed, or
    /// stops its sample. Hearing a voice does not pick it.
    func toggleSample(voice: String) {
        if sampleVoice == voice, samplePlaying || sampleLoading {
            stopSample()
        } else if let speaking {
            play(VoiceSpeaking(voice: voice, speed: speaking.speed))
        }
    }

    /// "Iris · 1×", for the row that opens the Voice page; nil until read.
    var summary: String? {
        speaking.map { "\($0.voice) · \(VoiceSpeaking.speedText($0.speed))" }
    }

    /// Stops the sample. A failed sample's line goes too, so it does not
    /// greet the next visit to the Voice page.
    func stopSample() {
        fetching?.cancel()
        fetching = nil
        player.stop()
        sampleLoading = false
        samplePlaying = false
        sampleFailed = false
    }

    private func play(_ pick: VoiceSpeaking) {
        stopSample()
        sampleFailed = false
        sampleVoice = pick.voice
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

    /// The line under the rows when something went wrong; nil otherwise.
    var status: String? {
        if failed { return String(localized: "Failed to load voice conversation settings") }
        if sampleFailed { return String(localized: "This voice couldn't play. Try again.") }
        return nil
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
