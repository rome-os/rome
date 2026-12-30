import AVFoundation
import SwiftUI
import UIKit

/// Where a voice conversation's words show: the chat it talks in.
@MainActor
protocol VoiceConversationWords: AnyObject {
    /// A voice conversation talks in the chat now.
    var voiceTalks: Bool { get set }
    /// The guardian's words not sent yet, as they grow; empty shows none.
    func voiceHeard(_ words: String)
    /// Rome sent the guardian's turn to the chat as the message `inputId`.
    func voiceTurnSent(_ text: String, inputId: String)
    /// The chat refused a turn, so nothing sent in this conversation was stored.
    func voiceTurnsRefused()
}

/// The open instance's one voice conversation (`Workspace.voiceConversation`):
/// which chat it talks in, whether it runs, Rome's state, mute, and why the
/// last one ended on its own. As in a call, it goes on wherever the guardian
/// goes: another chat, Settings, an app, the drawer, a thread, the Lock Screen
/// or another app in front (the `audio` background mode). Only End, the Lock
/// Screen's end, an error or closing the instance ends it. A call or Siri
/// pauses it, and it goes on after unless the system says not to. The screen
/// stays on while it runs in front.
@MainActor
@Observable
final class VoiceConversationController: VoiceConversationRemoteControl {
    private(set) var active = false
    private(set) var state: VoiceConversationState = .listening
    private(set) var muted = false
    private(set) var connection: VoiceConversationConnection = .connecting
    /// When Rome first answered; nil while the call is still being made.
    private(set) var startedAt: Date?
    /// The card in the chat's header is folded into the avatar. A new
    /// conversation starts with it open.
    private(set) var folded = false
    /// The chat the conversation talks in, or the last one did: its header
    /// shows the card, and its field the notice of how it ended.
    private(set) var chatId: String?
    /// A new topic chat's conversation is making its chat: `chatId` is the
    /// blank page's draft key until then, which no page can be returned to.
    private(set) var makingChat = false
    /// Why the last conversation ended on its own; it goes on the next edit,
    /// send or start. One without a fault also goes once seen for a while.
    private(set) var notice: VoiceConversationStopReason?
    @ObservationIgnored private let noticeTimer: VoiceNoticeTimer
    @ObservationIgnored private let makeAudio: @MainActor () -> VoiceConversationAudio
    @ObservationIgnored private var conversation: VoiceConversation?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    /// The Lock Screen and Dynamic Island's sign that a conversation runs.
    @ObservationIgnored private let presence: VoiceConversationPresence
    /// Where the Lock Screen's mute and end buttons find this conversation.
    @ObservationIgnored private let remote: VoiceConversationRemote
    /// Where the app's trips to the background and audio interruptions are told.
    @ObservationIgnored private let center: NotificationCenter
    /// Counts starts, so a chat made for one conversation never lands on a later one.
    @ObservationIgnored private var starts = 0
    /// The chat that shows the guardian's words as they are heard, then sent.
    @ObservationIgnored weak var words: VoiceConversationWords? {
        didSet {
            guard oldValue !== words else { return }
            oldValue?.voiceTalks = false
            words?.voiceTalks = true
        }
    }
    /// What Rome has heard of the guardian's turn, not sent yet.
    @ObservationIgnored private var heard = ""

    init(noticeTimer: VoiceNoticeTimer = VoiceNoticeTimer(), center: NotificationCenter = .default,
         makeAudio: @escaping @MainActor () -> VoiceConversationAudio = VoiceConversationAudios.make,
         presence: VoiceConversationPresence = VoiceConversationLiveActivityPresence(),
         remote: VoiceConversationRemote = .shared) {
        self.noticeTimer = noticeTimer
        self.center = center
        self.makeAudio = makeAudio
        self.presence = presence
        self.remote = remote
    }

    /// Starts a voice conversation in `chat`. Does nothing while one runs, or
    /// without a signed-in instance.
    func start(service: VoiceInputService, chat: String, words: VoiceConversationWords? = nil) {
        guard conversation == nil, let request = service.conversationSocketRequest() else { return }
        start(request: request, chat: chat, words: words)
    }

    /// Starts a voice conversation on a new topic chat's blank page, `draft`.
    /// Once the microphone is allowed, `makeChat` makes the chat, and the
    /// conversation talks in it from then on: a refused microphone makes
    /// none. nil from `makeChat` ends the conversation without a notice.
    func start(service: VoiceInputService, draft: String, makeChat: @escaping @MainActor () async -> (chat: String, words: VoiceConversationWords?)?) {
        guard conversation == nil, let request = service.conversationSocketRequest() else { return }
        start(request: request, chat: draft, makeChat: makeChat)
    }

    func start(request: URLRequest, chat: String, words: VoiceConversationWords? = nil,
               makeChat: (@MainActor () async -> (chat: String, words: VoiceConversationWords?)?)? = nil,
               session: URLSession = .shared) {
        guard conversation == nil else { return }
        starts += 1
        let start = starts
        self.words = words
        chatId = chat
        makingChat = makeChat != nil
        heard = ""
        notice = nil
        noticeTimer.cancel()
        state = .listening
        connection = .connecting
        startedAt = nil
        folded = false
        muted = false
        active = true
        // In front, the screen stays on while the conversation runs.
        UIApplication.shared.isIdleTimerDisabled = true
        // On the Lock Screen and in the Dynamic Island, while it runs, with
        // buttons that reach this conversation.
        presence.show()
        remote.current = self
        let audio = makeAudio()
        // The made chat is where the conversation's controls and words go.
        var make: (@MainActor () async -> String?)?
        if let makeChat {
            make = { @MainActor [weak self] in
                guard let made = await makeChat() else { return nil }
                // Only while this conversation runs: ended meanwhile, another may have started.
                if let self, self.active, self.starts == start {
                    self.chatId = made.chat
                    self.words = made.words
                    self.makingChat = false
                }
                return made.chat
            }
        }
        let conversation = VoiceConversation(
            request: request,
            chatId: chat,
            makeChat: make,
            audio: audio,
            session: session,
            handlers: .init(
                onState: { [weak self] state in self?.changed(state) },
                onEnded: { [weak self] reason in self?.ended(reason) },
                onHeard: { [weak self] words in self?.heardSoFar(words) },
                onTurn: { [weak self] text, inputId in self?.words?.voiceTurnSent(text, inputId: inputId) },
                onConnection: { [weak self] connection in self?.connected(connection) }
            )
        )
        self.conversation = conversation
        observe()
        conversation.start()
    }

    /// The guardian's End.
    func end() { conversation?.end() }

    /// Folds the card into the header's avatar, or opens it again.
    func setFolded(_ folded: Bool) {
        guard active else { return }
        self.folded = folded
    }

    func toggleMute() {
        setMuted(!muted)
    }

    /// Mutes or unmutes, as the Lock Screen's button asks: nothing changes
    /// when it already is so, so a repeated tap does no harm.
    func setMuted(_ muted: Bool) {
        guard let conversation, muted != self.muted else { return }
        self.muted = muted
        conversation.setMuted(muted)
        presence.setMuted(muted)
    }

    /// `chat`'s field is back on screen, perhaps with a new store: the words
    /// heard show in it again. Another chat's field changes nothing.
    func attach(words: VoiceConversationWords?, in chat: String?) {
        guard active, let chat, chat == chatId else { return }
        self.words = words
        showHeard()
    }

    /// `chat`'s field left the screen. The conversation goes on; a notice
    /// there that goes by itself goes now.
    func left(_ chat: String?) {
        guard !active, let chat, chat == chatId, let notice, notice.endsWithoutFault else { return }
        dismissNotice()
    }

    /// The guardian's own edit in `chat`'s field, or a send: its notice goes.
    func edited(in chat: String?) {
        guard let chat, chat == chatId else { return }
        edited()
    }

    /// The guardian's own edit in the field, or a send: the notice goes.
    func edited() {
        guard notice != nil, !active else { return }
        dismissNotice()
    }

    func changed(_ state: VoiceConversationState) {
        self.state = state
        showHeard()
    }

    func connected(_ connection: VoiceConversationConnection) {
        guard connection != self.connection else { return }
        self.connection = connection
        if connection == .connected, startedAt == nil { startedAt = .now }
        if connection == .reconnecting {
            UIAccessibility.post(notification: .announcement, argument: String(localized: "Reconnecting"))
        }
    }

    func heardSoFar(_ words: String) {
        heard = words
        showHeard()
    }

    /// The words heard, in the chat. None while Rome speaks: what is heard
    /// then may be Rome's own voice, so they wait until it stops.
    private func showHeard() {
        words?.voiceHeard(state == .speaking ? "" : heard)
    }

    private func ended(_ reason: VoiceConversationStopReason?) {
        heard = ""
        words?.voiceHeard("")
        // A refused turn stored nothing: the chat drops what showed it as sent.
        if reason == .chatRefused { words?.voiceTurnsRefused() }
        words = nil
        conversation = nil
        active = false
        makingChat = false
        muted = false
        state = .listening
        // `connection` and `startedAt` stay until the next start: the card
        // still shows the time as it shrinks away.
        UIApplication.shared.isIdleTimerDisabled = false
        presence.hide()
        remote.release(self)
        for observer in observers { center.removeObserver(observer) }
        observers = []
        guard let reason else { return }
        notice = reason
        UIAccessibility.post(notification: .announcement, argument: reason.notice)
        if reason.endsWithoutFault {
            noticeTimer.start { [weak self] in self?.notice = nil }
        }
    }

    private func dismissNotice() {
        notice = nil
        noticeTimer.cancel()
    }

    /// A call, Siri or another app taking the microphone stops the audio. When
    /// that ends and the system says the app may go on, the conversation goes
    /// on; otherwise it ends with a line that goes by itself. iOS may never
    /// say it ended: the app coming to the front resumes it too.
    private func observe() {
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.conversation?.cameToFront() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            if type == AVAudioSession.InterruptionType.began.rawValue {
                MainActor.assumeIsolated { self?.conversation?.interrupted() }
                return
            }
            guard type == AVAudioSession.InterruptionType.ended.rawValue else { return }
            let options = AVAudioSession.InterruptionOptions(rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            MainActor.assumeIsolated {
                if options.contains(.shouldResume) {
                    self?.conversation?.resumeAudio()
                } else {
                    self?.conversation?.end(.interrupted)
                }
            }
        })
    }
}
