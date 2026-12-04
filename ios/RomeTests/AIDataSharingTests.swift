import Foundation
import Testing
@testable import Rome

/// The consent page and Settings' "AI and your data" (App Review 5.1.2(i)):
/// who receives the guardian's data, and when the page asks.
@MainActor
@Suite struct AIDataSharingTests {
    private typealias Provider = AIToolsStatus.Provider

    private func status(claude: Bool = false, codex: Bool = false, default provider: DefaultModelProvider?) -> AIToolsStatus {
        AIToolsStatus(claude: Provider(loggedIn: claude), codex: Provider(loggedIn: codex), defaultProvider: .init(provider: provider))
    }

    @Test func theDefaultModelIsNamedWithItsCompany() {
        let sharing = AIDataSharing.of(status(claude: true, default: .anthropic), voice: nil)
        #expect(sharing.models == [.anthropic])
        #expect(sharing.modelText == "Anthropic (Claude)")
        #expect(sharing.messagesLine == "Sent to Anthropic (Claude) to write your Agent's replies.")
    }

    @Test func romeCreditsRunOnOpenAI() {
        #expect(AIDataSharing.of(status(default: .romeCredits), voice: nil).models == [.openai])
    }

    /// A chat can stay on the other logged-in account, so both are named, the default first.
    @Test func bothLoggedInNamesBoth() {
        let sharing = AIDataSharing.of(status(claude: true, codex: true, default: .openai), voice: nil)
        #expect(sharing.models == [.openai, .anthropic])
        #expect(sharing.modelText == "OpenAI (ChatGPT) and Anthropic (Claude)")
    }

    /// Not read yet, a visitor, or nothing set up: both companies, as either.
    @Test func anUnknownModelNamesBothAsEither() {
        for read in [nil, status(default: nil)] {
            let sharing = AIDataSharing.of(read, voice: nil)
            #expect(sharing.models.isEmpty)
            #expect(sharing.modelText == "Anthropic (Claude) or OpenAI (ChatGPT), whichever your Rome uses")
        }
    }

    @Test func voiceNamesTheSpeechProviderWhenRomeCloudDoes() {
        let voice = VoiceInputInfo(available: true, place: .init(provider: "Soniox", host: "stt.example.com"))
        let sharing = AIDataSharing.of(status(claude: true, default: .anthropic), voice: voice)
        #expect(sharing.voiceLine.contains("through Rome Cloud to Soniox"))
        #expect(sharing.voiceLine.hasSuffix("The text then goes to Anthropic (Claude)."))
        #expect(AIDataSharing.of(nil, voice: nil).voiceLine.contains("its speech provider"))
    }

    @Test func consentIsKeptUntilSignOut() throws {
        let defaults = try #require(UserDefaults(suiteName: "AIDataSharingTests-\(UUID().uuidString)"))
        let consent = AIConsent(defaults: defaults)
        consent.debugAsk = false
        #expect(consent.asks(isDemo: false))
        // Demo data sends nothing.
        #expect(!consent.asks(isDemo: true))
        consent.give()
        #expect(!consent.asks(isDemo: false))
        // Kept across launches, for every instance of the account.
        #expect(AIConsent(defaults: defaults).given)
        // Sign-out: the next account agrees again.
        consent.forget()
        #expect(consent.asks(isDemo: false))
        #expect(!AIConsent(defaults: defaults).given)
    }
}

@Suite struct ReportTargetTests {
    @Test func theReportCarriesTheIdsTheNoteAndTheReply() {
        let target = ReportTarget(chatId: "chat-1", messageId: "msg-9", text: "A reply")
        let body = target.body(note: "  rude  ")
        #expect(body.hasPrefix("Reported reply (iOS)\nReason: rude\nChat: chat-1\nMessage: msg-9\n\n"))
        #expect(body.hasSuffix("A reply"))
        #expect(target.body(note: "").contains("Reason: none given"))
        #expect(target.context == ["kind": .string("report"), "chatId": .string("chat-1"), "messageId": .string("msg-9")])
    }

    /// The server refuses feedback past 4,000 UTF-16 units, so a long reply
    /// is cut, emoji included, never inside a character.
    @Test func aLongReplyIsCutToTheServersLimit() {
        for unit in ["x", "👍🏽", "家👨‍👩‍👧"] {
            let text = String(repeating: unit, count: 5_000)
            let body = ReportTarget(chatId: "c", messageId: "m", text: text).body(note: String(repeating: "n", count: 300))
            #expect(body.utf16.count <= ReportTarget.bodyLimit)
            #expect(body.hasSuffix("…"))
            // Whole characters only: the cut reply is a start of the reply.
            let reply = String(body.dropLast()).components(separatedBy: "\n\n").last ?? ""
            #expect(text.hasPrefix(reply) && !reply.isEmpty)
        }
        // A note too long on its own still fits.
        let note = ReportTarget(chatId: "c", messageId: "m", text: "hi").body(note: String(repeating: "🙂", count: 3_000))
        #expect(note.utf16.count <= ReportTarget.bodyLimit)
        #expect(note.contains("\nMessage: m\n\nhi"), "a long note never pushes out the ids")
    }
}
