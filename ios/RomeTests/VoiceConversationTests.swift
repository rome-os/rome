import AVFoundation
import Foundation
import Network
import SwiftUI
import UIKit
import Testing
@testable import Rome

@MainActor
@Suite struct VoiceConversationTests {
    // MARK: The socket's messages

    @Test func readsWhatDrivesTheAudioAndTheChat() {
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"ready","sampleRate":24000}"#.utf8)) == .ready(sampleRate: 24000))
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"state","state":"thinking"}"#.utf8)) == .state(.thinking))
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"clear"}"#.utf8)) == .clear)
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"alive"}"#.utf8)) == .alive)
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"ended"}"#.utf8)) == .ended(nil))
        // Rome hung up as no one spoke; a reason this build does not know ends it plainly.
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"ended","reason":"idle"}"#.utf8)) == .ended(.idle))
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"ended","reason":"something-new"}"#.utf8)) == .ended(nil))
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"error","reason":"chat-refused"}"#.utf8)) == .error(.chatRefused))
    }

    /// The guardian's words, settled and pending as one, and the message
    /// Rome sent the turn as. Rome's own captions are left out.
    @Test func readsTheWordsHeardAndTheTurnSent() {
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"heard","settled":"Book a ","pending":"table"}"#.utf8)) == .heard("Book a table"))
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"heard","settled":"","pending":""}"#.utf8)) == .heard(""))
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"turn","text":"Book a table","inputId":"in-1"}"#.utf8)) == .turn(text: "Book a table", inputId: "in-1"))
        // An instance before `inputId` names no message to show.
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"turn","text":"a"}"#.utf8)) == nil)
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"caption","text":"a"}"#.utf8)) == nil)
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"something-new"}"#.utf8)) == nil)
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"state","state":"dreaming"}"#.utf8)) == nil)
    }

    /// While Rome speaks, what is heard may be its own voice: the chat shows
    /// none of it until Rome stops.
    @Test func theWordsHeardWaitWhileRomeSpeaks() {
        let words = WordsSink()
        let controller = VoiceConversationController()
        controller.words = words
        controller.heardSoFar("Book a")
        #expect(words.heard.last == "Book a")
        controller.changed(.speaking)
        controller.heardSoFar("Book a table")
        #expect(words.heard.last == "")
        controller.changed(.listening)
        #expect(words.heard.last == "Book a table")
    }

    /// The words grow in one faint row at the end of the chat, then become
    /// the message Rome sent, which the stored copy replaces by its id.
    @Test func theChatShowsTheWordsThenTheSentTurn() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: backend)
        store.voiceHeard("Book a")
        store.voiceHeard("Book a table ")
        #expect(store.pending.map(\.id) == [TranscriptStore.heardID])
        #expect(store.pending.first?.text == "Book a table" && store.pending.first?.state == .heard)
        store.voiceTurnSent("Book a table", inputId: "in-1")
        #expect(store.pending.map(\.id) == ["in-1"])
        #expect(store.pending.first?.state == .sent)
        // Nothing heard: no row.
        store.voiceHeard("  ")
        #expect(store.pending.map(\.id) == ["in-1"])
        // The stored message takes its place.
        backend.stored = [ChatMessage(id: "in-1", sessionId: "s", role: "user", content: #"[{"type":"text","content":"Book a table"}]"#, createdAt: RomeDate.string(.now))]
        await store.reload()
        #expect(store.pending.isEmpty)
    }

    /// A photo or words sent during a conversation join the turn Rome is
    /// answering; before and after it, a send ends the running turn.
    @Test func aSendDuringAConversationDoesNotCutRomeOff() async {
        let backend = FakeBackend()
        backend.sendSucceeds = true
        let store = TranscriptStore(sessionId: "chat", kind: .concierge, backend: backend)
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) })
        #expect(store.send("before"))
        await waitUntil { backend.sentPriorities.count == 1 }
        controller.start(request: Self.request, chat: "chat", words: store)
        #expect(store.send("", images: [ComposerImage(data: Data([0xFF, 0xD8]))]))
        await waitUntil { backend.sentPriorities.count == 2 }
        controller.end()
        #expect(store.send("after"))
        await waitUntil { backend.sentPriorities.count == 3 }
        #expect(backend.sentPriorities == [.now, .next, .now])
    }

    /// A chat that refused the turn stored nothing: the row that showed it sent goes.
    @Test func aRefusedTurnLeavesNoMessage() {
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: FakeBackend())
        store.voiceTurnSent("Book a table", inputId: "in-1")
        store.voiceHeard("and a taxi")
        store.voiceTurnsRefused()
        #expect(store.pending.map(\.id) == [TranscriptStore.heardID])
    }

    @Test func aReasonFromANewerInstanceStillEndsTheConversation() {
        #expect(VoiceConversationServerMessage(json: Data(#"{"type":"error","reason":"from-the-future"}"#.utf8)) == .error(.badRequest))
    }

    @Test func theStartNamesTheChatAndTheMicrophonesRate() throws {
        let start = VoiceConversationWire.start(chatId: #"chat "1""#, sampleRate: 16000)
        let object = try #require(JSONSerialization.jsonObject(with: Data(start.utf8)) as? [String: Any])
        #expect(object["type"] as? String == "start")
        #expect(object["chatId"] as? String == #"chat "1""#)
        #expect(object["sampleRate"] as? Int == 16000)
        #expect(VoiceConversationWire.sampleRate == VoiceInputWire.sampleRate)
    }

    @Test func onlyACallThatKeepsTheMicrophoneOrNoOneSpeaksOnEndsWithoutAFault() {
        let all: [VoiceConversationStopReason] = [
            .unavailable, .listeningFailed, .speakingFailed, .chatRefused, .timeLimit, .badRequest,
            .idle, .microphoneBlocked, .microphoneFailed, .connectionLost, .interrupted,
        ]
        #expect(all.filter(\.endsWithoutFault) == [.idle, .interrupted])
        for reason in all { #expect(!reason.notice.isEmpty) }
        #expect(VoiceConversationStopReason.microphoneBlocked.notice == String(localized: "Microphone blocked. Allow it in Settings"))
        #expect(VoiceConversationStopReason.idle.notice == String(localized: "No one spoke for a while, so the voice conversation ended"))
    }

    // MARK: Whether the header offers it

    @Test func theHeadersPhoneShowsOutsideAThreadOrReplyWhileNoneRuns() {
        #expect(VoiceConversationOffer.shows(available: true, replying: false, running: false))
        #expect(!VoiceConversationOffer.shows(available: false, replying: false, running: false))
        // Spoken turns go to the chat itself, where a thread or a reply would not show them.
        #expect(!VoiceConversationOffer.shows(available: true, replying: true, running: false))
        // One at a time, in any chat.
        #expect(!VoiceConversationOffer.shows(available: true, replying: false, running: true))
    }

    /// The phone widens the header's right by one overlapped 44 pt target, and
    /// on the narrowest iPhone (320 pt) the avatar still fits between the sides.
    @Test func theAvatarFitsBesideThePhone() {
        #expect(ChatHeaderButtons.width(phone: true) - ChatHeaderButtons.width(phone: false) == 34)
        #expect(320 - 24 - 2 * ChatHeaderButtons.width(phone: true) >= ChatIdentity.avatarSize)
    }

    // MARK: Send's place

    @Test func sendsPlaceHoldsSendThenStop() {
        // Something to send: Send, whatever else holds.
        #expect(Composer.slotControl(hasDraft: true, turnRuns: true, listening: false) == .send)
        #expect(Composer.slotControl(hasDraft: true, turnRuns: false, listening: true) == .send)
        // Empty: Stop while a turn runs, else nothing.
        #expect(Composer.slotControl(hasDraft: false, turnRuns: true, listening: false) == .stop)
        #expect(Composer.slotControl(hasDraft: false, turnRuns: false, listening: false) == nil)
        // Listening has its own stop beside it.
        #expect(Composer.slotControl(hasDraft: false, turnRuns: true, listening: true) == nil)
    }

    /// An empty place folds away, so voice input sits at the edge, as on the
    /// web; listening keeps the room the place had when it began.
    @Test func sendsPlaceTakesRoomOnlyWhenItHoldsSomething() {
        // An empty field: no room; Send brings it.
        #expect(!Composer.slotTakesRoom(holding: nil, listening: false, roomAtStart: false))
        #expect(Composer.slotTakesRoom(holding: .send, listening: false, roomAtStart: false))
        #expect(Composer.slotTakesRoom(holding: .stop, listening: false, roomAtStart: false))
        // Listening began with the place empty: words heard bring no Send.
        #expect(!Composer.slotTakesRoom(holding: .send, listening: true, roomAtStart: false))
        // It began beside Stop: the empty place keeps its room.
        #expect(Composer.slotTakesRoom(holding: nil, listening: true, roomAtStart: true))
    }

    /// A task chat's turn runs only once the server has the message: until
    /// its Stop shows, the place keeps its room, so voice input holds still.
    @Test func aSendKeepsSendsPlaceUntilItsStopShows() {
        #expect(Composer.slotTakesRoom(holding: nil, listening: false, roomAtStart: false, awaitingStop: true))
        #expect(Composer.slotTakesRoom(holding: .stop, listening: false, roomAtStart: false, awaitingStop: true))
        // Stop showed, or `stopWait` passed with none: the empty place folds.
        #expect(!Composer.slotTakesRoom(holding: nil, listening: false, roomAtStart: false, awaitingStop: false))
        #expect(Composer.stopWait > Composer.slotDoubleTap)
    }

    /// In this chat's voice conversation the place holds only Send, while
    /// typed words wait: the call's controls are in the header, and Rome is
    /// stopped by talking over it, so Stop never shows.
    @Test func duringAConversationSendsPlaceHoldsOnlySend() {
        #expect(Composer.slotControl(hasDraft: false, turnRuns: false, listening: false, inConversation: true) == nil)
        #expect(Composer.slotControl(hasDraft: false, turnRuns: true, listening: false, inConversation: true) == nil)
        #expect(Composer.slotControl(hasDraft: true, turnRuns: true, listening: false, inConversation: true) == .send)
    }

    /// A conversation in one chat leaves another chat's field its Stop.
    @Test func anotherChatsFieldKeepsStopDuringAConversation() {
        #expect(Composer.conversationTalksHere(running: true, in: "chat", chat: "chat"))
        #expect(!Composer.conversationTalksHere(running: true, in: "chat", chat: "other"))
        #expect(!Composer.conversationTalksHere(running: true, in: "chat", chat: nil))
        #expect(!Composer.conversationTalksHere(running: false, in: "chat", chat: "chat"))
        let here = Composer.conversationTalksHere(running: true, in: "chat", chat: "other")
        #expect(Composer.slotControl(hasDraft: true, turnRuns: false, listening: false, inConversation: here) == .send)
        #expect(Composer.slotControl(hasDraft: true, turnRuns: true, listening: false, inConversation: here) == .send)
        // Empty, it holds Stop while that chat's turn runs, else nothing.
        #expect(Composer.slotControl(hasDraft: false, turnRuns: true, listening: false, inConversation: here) == .stop)
        #expect(Composer.slotControl(hasDraft: false, turnRuns: false, listening: false, inConversation: here) == nil)
    }

    /// The line to return to a voice conversation shows on every page but
    /// its chat's: another chat, a task chat, Apps or Search (no chat).
    @Test func theReturnLineShowsAwayFromTheConversationsChat() {
        #expect(!VoiceConversationReturnSlot.shows(running: true, in: "main", page: "main"))
        #expect(VoiceConversationReturnSlot.shows(running: true, in: "main", page: "topic"))
        #expect(VoiceConversationReturnSlot.shows(running: true, in: "topic", page: "main"))
        #expect(VoiceConversationReturnSlot.shows(running: true, in: "topic", page: "task"))
        #expect(VoiceConversationReturnSlot.shows(running: true, in: "topic", page: nil))
        // None runs, or it has no chat: no line.
        #expect(!VoiceConversationReturnSlot.shows(running: false, in: "topic", page: "main"))
        #expect(!VoiceConversationReturnSlot.shows(running: true, in: nil, page: "main"))
    }

    @Test func theSecondTapOfADoubleTapOnSendsPlaceIsDropped() {
        let start = Date(timeIntervalSince1970: 1_000)
        let sent = Composer.SlotTap(control: .send, at: start)
        // Send cleared the field and Stop took its place: the same double tap.
        #expect(Composer.dropsSlotTap(.stop, at: start.addingTimeInterval(0.2), after: sent))
        // Stop ended a task chat's turn, its place folded, and voice input moved under the finger.
        #expect(Composer.dropsSlotTap(.listen, at: start.addingTimeInterval(0.2), after: Composer.SlotTap(control: .stop, at: start)))
        // A later tap, or another tap on the same control, is the guardian's.
        #expect(!Composer.dropsSlotTap(.stop, at: start.addingTimeInterval(Composer.slotDoubleTap), after: sent))
        #expect(!Composer.dropsSlotTap(.send, at: start.addingTimeInterval(0.2), after: sent))
        #expect(!Composer.dropsSlotTap(.stop, at: start, after: nil))
    }

    @Test func theInstancesAnswerShowsTheControlAndIsKeptForTheNextLaunch() async {
        let defaults = UserDefaults(suiteName: "voice-conversation-\(UUID())")!
        let backend = StubBackend()
        backend.conversationInfo = VoiceConversationInfo(available: true)
        let service = VoiceInputService(backend: backend, instance: "a", defaults: defaults)
        #expect(!service.conversationAvailable)
        await service.refresh(now: true)
        #expect(service.conversationAvailable)
        #expect(VoiceInputService(backend: StubBackend(), instance: "a", defaults: defaults).conversationAvailable)
        #expect(!VoiceInputService(backend: StubBackend(), instance: "b", defaults: defaults).conversationAvailable)
    }

    @Test func anInstanceThatCannotSayNowKeepsItsLastAnswer() async {
        let defaults = UserDefaults(suiteName: "voice-conversation-\(UUID())")!
        defaults.set(true, forKey: VoiceInputMarks.conversationAvailablePrefix + "a")
        let backend = StubBackend()
        backend.conversationError = .network
        let service = VoiceInputService(backend: backend, instance: "a", defaults: defaults)
        await service.refresh(now: true)
        #expect(service.conversationAvailable)
    }

    @Test func signingOutForgetsWhichInstancesOfferVoiceConversations() {
        let defaults = UserDefaults(suiteName: "voice-conversation-\(UUID())")!
        defaults.set(true, forKey: VoiceInputMarks.conversationAvailablePrefix + "a")
        VoiceInputMarks.removeAll(defaults: defaults)
        #expect(!VoiceInputService(backend: StubBackend(), instance: "a", defaults: defaults).conversationAvailable)
    }

    @Test func standInsOfferNoVoiceConversation() async throws {
        let backend = DemoBackend()
        #expect(try await backend.voiceConversationInfo() == nil)
        #expect(backend.voiceConversationSocket() == nil)
    }

    // MARK: Starting and ending

    @Test func aRefusedMicrophoneEndsAtOnceAndSaysWhere() async {
        let audio = FakeAudio(allowed: false)
        let controller = VoiceConversationController(makeAudio: { audio })
        controller.start(request: Self.request, chat: "chat")
        #expect(controller.active)
        await waitUntil { !controller.active }
        #expect(controller.notice == .microphoneBlocked)
        #expect(!audio.started)
        // The guardian's next edit takes the line down.
        controller.edited()
        #expect(controller.notice == nil)
    }

    @Test func lockingTheScreenOrOpeningAnotherAppKeepsItGoing() async throws {
        // Rome never answers: the conversation waits, on.
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        // The app's own center would send every other test to the background too.
        let center = NotificationCenter()
        let controller = VoiceConversationController(center: center, makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "chat")
        await waitUntil { audio.started }
        center.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        try await Task.sleep(for: .milliseconds(100))
        #expect(controller.active)
        #expect(!audio.closed)
        controller.end()
    }

    @Test func aCallThatEndsLetsItGoOnWithoutPlayingWhatWasSaidMeanwhile() async throws {
        // Rome never answers: the conversation waits, on.
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        let center = NotificationCenter()
        let controller = VoiceConversationController(center: center, makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "chat")
        await waitUntil { audio.started }
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ])
        #expect(controller.active)
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
            AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
        ])
        await waitUntil { audio.resumed == 1 }
        #expect(controller.active)
        #expect(audio.resumed == 1)
        controller.end()
    }

    @Test func aCallThatKeepsTheMicrophoneEndsItWithALineThatGoesByItself() async throws {
        // Rome never answers: the conversation waits, on.
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        let center = NotificationCenter()
        let controller = VoiceConversationController(center: center, makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "chat")
        await waitUntil { audio.started }
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
        ])
        await waitUntil { !controller.active }
        #expect(!controller.active)
        #expect(controller.notice == .interrupted)
        #expect(audio.resumed == 0)
        // Leaving another chat leaves it; leaving its own takes a line that goes by itself down.
        controller.left("other")
        #expect(controller.notice == .interrupted)
        controller.left("chat")
        #expect(controller.notice == nil)
    }

    @Test func comingBackToTheAppResumesACallThatNeverSaidItEnded() async throws {
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        let center = NotificationCenter()
        let controller = VoiceConversationController(center: center, makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "chat")
        await waitUntil { audio.started }
        // Coming to the front with no call under way resumes nothing.
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ])
        try await Task.sleep(for: .milliseconds(50))
        #expect(audio.resumed == 0)
        // iOS never says the call ended: coming back to the app resumes it.
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        await waitUntil { audio.resumed == 1 }
        #expect(controller.active)
        #expect(audio.resumed == 1)
        controller.end()
    }

    @Test func comingBackToTheAppDuringTheCallKeepsItPaused() async throws {
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        let center = NotificationCenter()
        let controller = VoiceConversationController(center: center, makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "chat")
        await waitUntil { audio.started }
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ])
        // The call goes on: the audio cannot start, and the conversation waits.
        audio.refusesResume = true
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        try await Task.sleep(for: .milliseconds(50))
        #expect(controller.active)
        #expect(audio.resumed == 0)
        // The call ends.
        audio.refusesResume = false
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
            AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
        ])
        await waitUntil { audio.resumed == 1 }
        #expect(controller.active)
        #expect(audio.resumed == 1)
        controller.end()
    }

    @Test func aCallThatEndsWhileTheAudioCannotStartWaitsForTheApp() async throws {
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        let center = NotificationCenter()
        let controller = VoiceConversationController(center: center, makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "chat")
        await waitUntil { audio.started }
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ])
        // The call ends with the phone locked, and the audio cannot start yet.
        audio.refusesResume = true
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
            AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
        ])
        try await Task.sleep(for: .milliseconds(50))
        #expect(controller.active)
        #expect(controller.notice == nil)
        #expect(audio.resumed == 0)
        // The guardian comes back to the app: the audio starts.
        audio.refusesResume = false
        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        await waitUntil { audio.resumed == 1 }
        #expect(controller.active)
        #expect(audio.resumed == 1)
        controller.end()
    }

    @Test func aCallPausesTheReconnectWindowAndItsEndGivesAWholeOne() {
        var window = ReconnectWindow()
        // A drop starts the window, once.
        let first = window.dropped()
        let again = window.dropped()
        #expect(first && !again)
        // A call: the window stops, and a drop meanwhile starts none.
        window.pause()
        let duringCall = window.dropped()
        #expect(!duringCall && !window.running)
        // The call ends with the connection still down: a whole window from now.
        let afterCall = window.resumed(connected: false)
        #expect(afterCall && window.running)
        // Rome answers again; a call that ends with the connection up starts none.
        window.recovered()
        window.pause()
        let connected = window.resumed(connected: true)
        #expect(!connected && !window.running)
    }

    @Test func aFirstConnectionKeepsTheFirstWordsAndAReconnectWaitsForReady() {
        var gate = MicrophoneGate()
        // The guardian may speak at once: their first words go out behind `start`.
        gate.attached(reconnecting: false)
        #expect(gate.open)
        // A reconnect drops what comes before Rome is ready, so no burst follows a slow handshake.
        gate.attached(reconnecting: true)
        #expect(!gate.open)
        gate.ready()
        #expect(gate.open)
    }

    @Test func aConversationRomeNeverAnsweredEndsAtOnceAndSaysSo() async {
        let audio = FakeAudio(allowed: true)
        let controller = VoiceConversationController(makeAudio: { audio })
        // Nothing listens on port 9: the first connection fails, and is not called again.
        controller.start(request: Self.request, chat: "chat")
        await waitUntil { !controller.active }
        #expect(!controller.active)
        #expect(controller.notice == .connectionLost)
    }

    @Test func leftoverActivitiesGoAtLaunchAndWhenAConversationStarts() {
        let showing = ["crashed", "earlier", "now"]
        // At launch no conversation runs: every one showing goes.
        #expect(VoiceConversationLeftovers.toEnd(showing: showing, keeping: nil) == ["crashed", "earlier", "now"])
        // A conversation that starts keeps its own and ends the rest.
        #expect(VoiceConversationLeftovers.toEnd(showing: showing, keeping: "now") == ["crashed", "earlier"])
        #expect(VoiceConversationLeftovers.toEnd(showing: [], keeping: nil).isEmpty)
    }

    @Test func aRunningConversationShowsOnTheLockScreenUntilItEnds() async {
        let presence = FakePresence()
        let audio = FakeAudio(allowed: true)
        let controller = VoiceConversationController(makeAudio: { audio }, presence: presence)
        controller.start(request: Self.request, chat: "chat")
        #expect(presence.shown == 1)
        #expect(presence.hidden == 0)
        controller.end()
        #expect(presence.hidden == 1)

        // One that ends on its own goes too.
        let refused = FakePresence()
        let blocked = VoiceConversationController(makeAudio: { FakeAudio(allowed: false) }, presence: refused)
        blocked.start(request: Self.request, chat: "chat")
        #expect(refused.shown == 1)
        await waitUntil { !blocked.active }
        #expect(refused.hidden == 1)
    }

    @Test func theLockScreensButtonsReachTheRunningConversation() {
        let presence = FakePresence()
        let remote = VoiceConversationRemote()
        let audio = FakeAudio(allowed: true)
        let controller = VoiceConversationController(makeAudio: { audio }, presence: presence, remote: remote)
        #expect(remote.current == nil)
        controller.start(request: Self.request, chat: "chat")
        #expect(remote.current === controller)

        // Mute from the Lock Screen and unmute in the field: both follow.
        remote.current?.setMuted(true)
        #expect(controller.muted)
        controller.toggleMute()
        #expect(!controller.muted)
        #expect(presence.mutes == [true, false])

        // End from the Lock Screen: the buttons reach nothing after.
        remote.current?.end()
        #expect(!controller.active)
        #expect(presence.hidden == 1)
        #expect(remote.current == nil)
    }

    @Test func theLockScreensMuteDoesWhatTheButtonShowed() {
        let presence = FakePresence()
        let remote = VoiceConversationRemote()
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) }, presence: presence, remote: remote)
        controller.start(request: Self.request, chat: "chat")

        // A second tap on Mute before the card redraws keeps the microphone muted.
        remote.current?.setMuted(true)
        remote.current?.setMuted(true)
        #expect(controller.muted)
        // So does Unmute on a card that still shows it after the field unmuted.
        remote.current?.setMuted(false)
        remote.current?.setMuted(false)
        #expect(!controller.muted)
        // Only real changes reach the Lock Screen.
        #expect(presence.mutes == [true, false])
        controller.end()
    }

    @Test func anEndedConversationLeavesTheButtonsToTheOneRunning() {
        let remote = VoiceConversationRemote()
        let first = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) }, presence: FakePresence(), remote: remote)
        let second = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) }, presence: FakePresence(), remote: remote)
        first.start(request: Self.request, chat: "one")
        second.start(request: Self.request, chat: "two")
        first.end()
        #expect(remote.current === second)
        second.end()
        #expect(remote.current == nil)
    }

    @Test func theGuardiansEndLeavesNoLine() async {
        let audio = FakeAudio(allowed: true)
        let controller = VoiceConversationController(makeAudio: { audio })
        controller.start(request: Self.request, chat: "chat")
        controller.end()
        #expect(!controller.active)
        #expect(controller.notice == nil)
        #expect(audio.closed)
    }

    /// The conversation is the instance's, not a field's: leaving its chat
    /// (another chat, Settings, the drawer, a thread) and edits in other chats
    /// leave it running. Only End ends it.
    @Test func leavingItsChatKeepsTheConversationGoing() {
        let audio = FakeAudio(allowed: true)
        let controller = VoiceConversationController(makeAudio: { audio })
        controller.start(request: Self.request, chat: "chat")
        #expect(controller.chatId == "chat")
        controller.left("chat")
        controller.left("other")
        controller.edited(in: "other")
        #expect(controller.active)
        #expect(!audio.closed)
        controller.end()
        #expect(!controller.active)
        #expect(audio.closed)
        // The chat it talked in stays named, for the notice of how it ended.
        #expect(controller.chatId == "chat")
    }

    /// Back in its chat, perhaps with a new store, the words heard show there
    /// again; another chat's field takes nothing.
    @Test func itsChatComingBackShowsTheWordsAgain() {
        let first = WordsSink()
        let again = WordsSink()
        let elsewhere = WordsSink()
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) })
        controller.start(request: Self.request, chat: "chat", words: first)
        controller.heardSoFar("Book a")
        controller.attach(words: elsewhere, in: "other")
        controller.attach(words: elsewhere, in: nil)
        controller.heardSoFar("Book a table")
        #expect(first.heard.last == "Book a table")
        #expect(elsewhere.heard.isEmpty)
        controller.attach(words: again, in: "chat")
        #expect(again.heard.last == "Book a table")
        controller.end()
        // Ended, it attaches to nothing.
        let late = WordsSink()
        controller.attach(words: late, in: "chat")
        #expect(late.heard.isEmpty)
    }

    /// A notice shows in the chat the conversation ended in: only that chat's
    /// own edit takes a fault's line down.
    @Test func aNoticeBelongsToTheChatItEndedIn() async {
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: false) })
        controller.start(request: Self.request, chat: "chat")
        await waitUntil { !controller.active }
        #expect(controller.notice == .microphoneBlocked)
        controller.edited(in: "other")
        controller.edited(in: nil)
        controller.left("chat")
        #expect(controller.notice == .microphoneBlocked)
        controller.edited(in: "chat")
        #expect(controller.notice == nil)
    }

    // MARK: A new topic chat's blank page

    /// A new topic chat's blank page offers a conversation too: it makes
    /// the chat once the microphone is allowed, then talks and shows its
    /// words there.
    @Test func aBlankPagesConversationMakesItsChatOnceTheMicrophoneIsOn() async throws {
        let server = try SilentServer()
        defer { server.stop() }
        let audio = FakeAudio(allowed: true)
        let words = WordsSink()
        var made = 0
        let controller = VoiceConversationController(makeAudio: { audio })
        controller.start(request: try await server.request(), chat: "blank-1", makeChat: {
            made += 1
            #expect(audio.started == false)
            return ("topic-new", words)
        })
        // The page's own field shows it while the chat is made; no page can
        // be returned to yet.
        #expect(controller.active)
        #expect(controller.chatId == "blank-1")
        #expect(controller.makingChat)
        await waitUntil { controller.chatId == "topic-new" }
        #expect(!controller.makingChat)
        await waitUntil { audio.started }
        #expect(made == 1)
        controller.heardSoFar("Plan a trip")
        #expect(words.heard.last == "Plan a trip")
        controller.end()
    }

    /// A chat made for a conversation that ended meanwhile never lands on the
    /// conversation started after it.
    @Test func aChatMadeTooLateLeavesTheNextConversationAlone() async throws {
        let server = try SilentServer()
        defer { server.stop() }
        let request = try await server.request()
        let gate = MadeChatGate()
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) })
        controller.start(request: request, chat: "blank-1", makeChat: { await gate.wait() })
        await waitUntil { gate.waiting }
        controller.end()
        #expect(!controller.makingChat)
        let words = WordsSink()
        controller.start(request: request, chat: "topic-b", words: words)
        gate.open(("topic-a", WordsSink()))
        try await Task.sleep(for: .milliseconds(100))
        #expect(controller.active)
        #expect(controller.chatId == "topic-b")
        controller.heardSoFar("Still here")
        #expect(words.heard.last == "Still here")
        controller.end()
    }

    /// A refused microphone makes no empty chat, and says so on the page.
    @Test func aRefusedMicrophoneMakesNoChat() async {
        var made = 0
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: false) })
        controller.start(request: Self.request, chat: "blank-1", makeChat: {
            made += 1
            return ("topic-new", nil)
        })
        await waitUntil { !controller.active }
        #expect(made == 0)
        #expect(controller.notice == .microphoneBlocked)
        #expect(controller.chatId == "blank-1")
    }

    /// A chat that cannot be made ends the conversation with no line of its
    /// own: the page says the chat could not start.
    @Test func aChatThatCannotBeMadeEndsTheConversation() async {
        let audio = FakeAudio(allowed: true)
        let controller = VoiceConversationController(makeAudio: { audio })
        controller.start(request: Self.request, chat: "blank-1", makeChat: { nil })
        await waitUntil { !controller.active }
        #expect(controller.notice == nil)
        #expect(!audio.started)
        #expect(audio.closed)
    }

    // MARK: The card in the header

    /// Only its own chat's header shows the conversation, and a new one
    /// starts with its card open.
    @Test func aConversationStartsWithItsCardOpen() {
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) })
        // None runs: nothing to fold.
        controller.setFolded(true)
        #expect(!controller.folded)
        controller.start(request: Self.request, chat: "chat")
        #expect(!controller.folded)
        controller.setFolded(true)
        #expect(controller.folded)
        controller.end()
        controller.start(request: Self.request, chat: "chat")
        #expect(!controller.folded)
        controller.end()
    }

    /// The time runs from Rome's first answer, and goes on through a
    /// connection that drops and comes back.
    @Test func theTimeRunsFromRomesFirstAnswerThroughAReconnect() {
        let controller = VoiceConversationController(makeAudio: { FakeAudio(allowed: true) })
        controller.start(request: Self.request, chat: "chat")
        #expect(controller.startedAt == nil)
        controller.connected(.connected)
        let startedAt = controller.startedAt
        #expect(startedAt != nil)
        controller.connected(.reconnecting)
        #expect(controller.connection == .reconnecting)
        controller.connected(.connected)
        #expect(controller.startedAt == startedAt)
        controller.end()
        // The card shrinks away with the time still on it.
        #expect(controller.startedAt == startedAt)
        controller.start(request: Self.request, chat: "chat")
        #expect(controller.startedAt == nil)
        controller.end()
    }

    @Test func theCardSaysWhatTheCallWaitsOnElseTheTime() {
        #expect(VoiceConversationLine.words(.asking, muted: false, inCard: true) == "Allow microphone")
        #expect(VoiceConversationLine.words(.asking, muted: false, inCard: false) == "Connecting")
        #expect(VoiceConversationLine.words(.connecting, muted: false, inCard: true) == "Connecting")
        #expect(VoiceConversationLine.words(.reconnecting, muted: true, inCard: false) == "Reconnecting")
        // The time.
        #expect(VoiceConversationLine.words(.connected, muted: false, inCard: false) == nil)
        // Muted, the card says so beside the time; folded, the line does in its place.
        #expect(VoiceConversationLine.words(.connected, muted: true, inCard: true) == nil)
        #expect(VoiceConversationLine.words(.connected, muted: true, inCard: false) == "Muted")
    }

    /// End ended the folded call and the phone took its place back, or the
    /// card folded and the avatar took its figure's place: the second tap of a
    /// double tap starts no new call and does not open the card again.
    @Test func aDoubleTapInTheHeaderCountsOnce() {
        let ended = Date(timeIntervalSince1970: 1_000)
        #expect(!VoiceConversationOffer.takesTap(at: ended.addingTimeInterval(0.2), after: ended))
        #expect(VoiceConversationOffer.takesTap(at: ended.addingTimeInterval(Composer.slotDoubleTap), after: ended))
        #expect(VoiceConversationOffer.takesTap(at: ended, after: nil))
    }

    /// The bar grows with the text up to a size that still leaves the
    /// chat room on the smallest iPhone.
    @Test func theCardStopsGrowingWithTheText() {
        #expect(VoiceConversationCard.barHeight(for: .xxxLarge) > VoiceConversationCard.barHeight(for: .large))
        #expect(VoiceConversationCard.barHeight(for: .accessibility5) == VoiceConversationCard.barHeight(for: .accessibility1))
    }

    /// The bar stands 12 pt below the header's 44 pt buttons at every text
    /// size, and is 68 pt tall until larger text needs more.
    @Test func theCardsBarStandsBelowTheHeadersButtons() {
        #expect(VoiceConversationCard.barTop(for: .large) == 66)
        #expect(VoiceConversationCard.barHeight(for: .large) == 68)
        for size in DynamicTypeSize.allCases {
            let buttonsEnd = ChatIdentity.restingHeight(for: size) / 2 + 22
            #expect(abs(VoiceConversationCard.barTop(for: size) - buttonsEnd - 12) <= 0.5)
        }
    }

    // MARK: The audio

    @Test func theReplysSamplesPlayAsTheyCame() throws {
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1))
        var samples: [Int16] = [0, 16384, -16384, Int16.max, Int16.min]
        let chunk = Data(bytes: &samples, count: samples.count * 2)
        let buffer = try #require(SpeakerphoneAudio.buffer(chunk, format: format))
        #expect(buffer.frameLength == 5)
        let channel = try #require(buffer.floatChannelData?[0])
        #expect(channel[0] == 0)
        #expect(channel[1] == 0.5)
        #expect(channel[2] == -0.5)
        #expect(channel[4] == -1)
        #expect(SpeakerphoneAudio.buffer(Data(), format: format) == nil)
    }

    // MARK: Helpers

    /// Nowhere: no test reaches a socket.
    private static let request = URLRequest(url: URL(string: "ws://127.0.0.1:9/ws/voice-conversation")!)

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<100 where !condition() { try? await Task.sleep(for: .milliseconds(20)) }
    }
}

/// The microphone and speaker, which Rome doesn't own: it says what was asked of it.
@MainActor
private final class FakeAudio: VoiceConversationAudio {
    let allowed: Bool
    private(set) var started = false
    private(set) var closed = false
    private(set) var resumed = 0

    init(allowed: Bool) { self.allowed = allowed }

    func requestAccess() async -> Bool { allowed }
    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) throws { started = true }
    func play(_ chunk: Data, sampleRate: Int) {}
    func clear() {}
    /// The system still keeps the audio, as during a call.
    var refusesResume = false
    func resume() throws {
        if refusesResume { throw VoiceAudioError.noInput }
        resumed += 1
    }
    func close() { closed = true }
}

/// A local port that takes connections and never answers: a socket to it
/// waits in its opening handshake, so a conversation on it stays on.
private final class SilentServer: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var held: [NWConnection] = []

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: .global())
            self?.hold(connection)
        }
        listener.start(queue: .global())
    }

    private func hold(_ connection: NWConnection) {
        lock.withLock { held.append(connection) }
    }

    /// The socket's request, once the port is open.
    func request() async throws -> URLRequest {
        for _ in 0..<200 {
            if let port = listener.port?.rawValue, port != 0 {
                return URLRequest(url: URL(string: "ws://127.0.0.1:\(port)/ws/voice-conversation")!)
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw CancellationError()
    }

    func stop() {
        listener.cancel()
        lock.withLock { for connection in held { connection.cancel() } }
    }
}

/// The Lock Screen and Dynamic Island, which tests leave alone: it counts.
@MainActor
private final class FakePresence: VoiceConversationPresence {
    private(set) var shown = 0
    private(set) var hidden = 0
    /// Each mute state it was told, in order.
    private(set) var mutes: [Bool] = []
    func show() { shown += 1 }
    func setMuted(_ muted: Bool) { mutes.append(muted) }
    func hide() { hidden += 1 }
}

/// Holds a new topic chat's creation until the test lets it finish.
@MainActor
private final class MadeChatGate {
    private(set) var waiting = false
    private var made: (chat: String, words: VoiceConversationWords?)??

    func wait() async -> (chat: String, words: VoiceConversationWords?)? {
        waiting = true
        while made == nil { try? await Task.sleep(for: .milliseconds(10)) }
        return made ?? nil
    }

    func open(_ made: (chat: String, words: VoiceConversationWords?)?) {
        self.made = .some(made)
    }
}

/// Records what a voice conversation hands its chat.
@MainActor
private final class WordsSink: VoiceConversationWords {
    var voiceTalks = false
    var heard: [String] = []
    var sent: [(text: String, inputId: String)] = []
    var refused = 0
    func voiceHeard(_ words: String) { heard.append(words) }
    func voiceTurnSent(_ text: String, inputId: String) { sent.append((text, inputId)) }
    func voiceTurnsRefused() { refused += 1 }
}

/// Settings' voice and speed of a voice conversation, and their sample (#2694).
@MainActor
@Suite struct ConversationVoiceTests {
    private final class StubPlayer: VoiceSamplePlaying {
        var played: [Data] = []
        var done: (@MainActor (Bool) -> Void)?
        var stops = 0
        func play(_ wav: Data, done: @escaping @MainActor (Bool) -> Void) -> Bool {
            played.append(wav)
            self.done = done
            return true
        }
        func stop() { stops += 1 }
    }

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<200 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func pickingAVoiceSavesItAndPlaysItsSample() async {
        let backend = FakeBackend()
        backend.sample = Data("wav".utf8)
        let player = StubPlayer()
        let model = ConversationVoiceModel(backend: backend, player: player, language: "zh")
        await model.load()
        #expect(model.speaking == .standard)
        await model.pick(voice: "Reid")
        #expect(backend.savedSpeaking == [VoiceSpeaking(voice: "Reid", speed: 1)])
        await waitUntil { !player.played.isEmpty }
        #expect(backend.sampleAsks.first?.1 == "zh")
        #expect(model.samplePlaying)
        // Heard in full, it plays again without asking the provider.
        player.done?(true)
        #expect(!model.samplePlaying)
        model.toggleSample(voice: "Reid")
        #expect(player.played.count == 2 && backend.sampleAsks.count == 1)
        // The same pick again changes nothing.
        await model.pick(voice: "Reid")
        #expect(backend.savedSpeaking.count == 1)
    }

    @Test func aSpeedIsSavedAsTheWebSavesIt() async {
        let backend = FakeBackend()
        let model = ConversationVoiceModel(backend: backend, player: StubPlayer())
        await model.load()
        await model.pick(speed: 1.2)
        #expect(backend.savedSpeaking == [VoiceSpeaking(voice: "Iris", speed: 1.2)])
        #expect(VoiceSpeaking(voice: "Iris", speed: 1.2).json == .object(["voice": .string("Iris"), "speed": .number(1.2)]))
        #expect(VoiceSpeaking.speeds.map(VoiceSpeaking.speedText) == ["0.9×", "1×", "1.1×", "1.2×", "1.3×"])
        #expect(VoiceSpeaking.voices.allSatisfy { !VoiceSpeaking.describe($0).isEmpty })
    }

    @Test func aFailedSaveKeepsThePickBeforeAndSaysSo() async {
        let backend = FakeBackend()
        backend.speakingSaveError = .server(status: 400, message: "Pick a listed voice")
        let model = ConversationVoiceModel(backend: backend, player: StubPlayer())
        await model.load()
        await model.pick(voice: "Nina")
        #expect(model.speaking == .standard)
        #expect(model.failed && model.status == "Failed to load voice conversation settings")
    }

    @Test func aSampleThatCannotPlaySaysSo() async {
        let backend = FakeBackend()
        let model = ConversationVoiceModel(backend: backend, player: StubPlayer())
        await model.load()
        model.toggleSample(voice: "Iris")
        #expect(model.sampleLoading)
        await waitUntil { !model.sampleLoading }
        #expect(model.sampleFailed && model.status == "This voice couldn't play. Try again.")
    }

    /// A voice's ▶ plays it at the picked speed and picks nothing; ▶ again stops it.
    @Test func aVoicesSampleButtonPlaysItWithoutPickingIt() async {
        let backend = FakeBackend()
        backend.sample = Data("wav".utf8)
        backend.speaking = VoiceSpeaking(voice: "Iris", speed: 1.2)
        let player = StubPlayer()
        let model = ConversationVoiceModel(backend: backend, player: player)
        await model.load()
        model.toggleSample(voice: "Adrian")
        await waitUntil { !player.played.isEmpty }
        #expect(backend.sampleAsks.map(\.0) == [VoiceSpeaking(voice: "Adrian", speed: 1.2)])
        #expect(model.sampleVoice == "Adrian" && model.samplePlaying)
        #expect(model.speaking == VoiceSpeaking(voice: "Iris", speed: 1.2) && backend.savedSpeaking.isEmpty)
        model.toggleSample(voice: "Adrian")
        #expect(!model.samplePlaying && player.stops > 0)
    }

    /// The Settings row and the Voice page share the model: a read on its way
    /// while a voice is picked does not put the older voice back.
    @Test func aReadOnItsWayKeepsAPickMadeMeanwhile() async {
        let backend = FakeBackend()
        let model = ConversationVoiceModel(backend: backend, player: StubPlayer())
        await model.load()
        backend.duringSpeakingRead = {
            backend.duringSpeakingRead = nil
            await model.pick(voice: "Nina")
        }
        await model.load()
        #expect(backend.speaking.voice == "Nina")
        #expect(model.speaking?.voice == "Nina")
        // A later read answers as the server holds it.
        await model.load()
        #expect(model.speaking?.voice == "Nina")
    }

    /// A streamed WAV leaves its sizes unknown; the player gets them filled in.
    @Test func aStreamedSampleGetsItsSizes() {
        var wav = Data("RIFF".utf8) + Data([0xFF, 0xFF, 0xFF, 0xFF]) + Data("WAVEfmt ".utf8)
        wav += Data(count: 20)
        wav += Data("data".utf8) + Data([0xFF, 0xFF, 0xFF, 0xFF]) + Data(count: 100)
        let sized = WAVSamplePlayer.sized(wav)
        #expect(sized.count == 144)
        #expect(Array(sized[4..<8]) == [136, 0, 0, 0])
        #expect(Array(sized[40..<44]) == [100, 0, 0, 0])
        #expect(WAVSamplePlayer.sized(Data("nope".utf8)) == Data("nope".utf8))
    }
}
