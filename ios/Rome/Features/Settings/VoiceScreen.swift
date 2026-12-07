import SwiftUI

/// When Settings shows its Voice row, and what the Voice page holds.
@MainActor
enum VoicePage {
    /// A voice conversation is offered, and its voice and speed are the
    /// guardian's: one setting for the whole Rome.
    static func speaks(_ workspace: Workspace) -> Bool {
        !workspace.isVisitor && workspace.voiceInput.conversationAvailable
    }

    /// The row shows only while there is voice input or a voice conversation to set.
    static func shown(_ workspace: Workspace) -> Bool {
        workspace.voiceInput.available || speaks(workspace)
    }
}

/// Settings → Voice: the microphone voice input records from; then, where a
/// voice conversation is offered to the guardian, the voice it speaks with,
/// each with a sample to hear, and its speed. The web's `VoiceConversationRows`.
struct VoiceScreen: View {
    let workspace: Workspace

    private var model: ConversationVoiceModel { workspace.conversationVoice }

    var body: some View {
        let speaks = VoicePage.speaks(workspace)
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if workspace.voiceInput.available {
                    SettingsGroup(header: "Input", caps: true) {
                        // Only while Rome Cloud cannot serve voice input: why.
                        if let problem = workspace.voiceInput.info?.problemText {
                            SettingsRow(systemImage: "mic", title: "Voice input") {
                                Text(verbatim: problem)
                                    .romeFont(15)
                                    .foregroundStyle(Palette.sub)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("Voice input")
                            .accessibilityValue(Text(verbatim: problem))
                            .accessibilityIdentifier("voice-input-place")
                        }
                        MicrophoneRow(last: true)
                    }
                }
                if speaks {
                    VStack(alignment: .leading, spacing: 8) {
                        SettingsGroup(header: "Conversation voice", caps: true) {
                            let voices = VoiceSpeaking.voices
                            ForEach(Array(voices.enumerated()), id: \.element) { index, voice in
                                VoiceOptionRow(voice: voice, model: model, last: index == voices.count - 1)
                            }
                        }
                        Group {
                            Text("Tap a voice to hear a sample.")
                                .foregroundStyle(Palette.sub)
                            if let status = model.status {
                                Text(verbatim: status)
                                    .foregroundStyle(Palette.destructive)
                                    .accessibilityAddTraits(.updatesFrequently)
                            }
                        }
                        .romeFont(13)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                    }
                    SettingsGroup(header: "Conversation speed", caps: true) {
                        SpeedPicker(model: model)
                            .padding(16)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Voice", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task(id: speaks) { if speaks { await model.load() } }
        .onDisappear { model.stopSample() }
    }
}

/// One voice: its sample button, its name and what it sounds like, and a
/// check when it is the one picked. A tap on the row picks the voice, which
/// plays its sample; the button only plays it. Every row keeps the check's
/// column, so the names line up whichever voice is picked.
private struct VoiceOptionRow: View {
    let voice: String
    let model: ConversationVoiceModel
    var last = false

    /// Where the name starts, from the card's edge: the hairline starts there too.
    private static let textLeading: CGFloat = 64

    var body: some View {
        let picked = model.speaking?.voice == voice
        ZStack(alignment: .leading) {
            Button { Task { await model.pick(voice: voice) } } label: {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: voice)
                            .romeFont(17)
                            .foregroundStyle(Palette.fg)
                        Text(verbatim: VoiceSpeaking.describe(voice))
                            .romeFont(13)
                            .foregroundStyle(Palette.sub)
                    }
                    Spacer(minLength: 8)
                    Image(systemName: "checkmark")
                        .romeFont(16, .semibold)
                        .foregroundStyle(Palette.success)
                        .opacity(picked ? 1 : 0)
                        .frame(width: 22)
                }
                .padding(.leading, Self.textLeading)
                .padding(.trailing, 16)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(RowPressStyle())
            .disabled(model.speaking == nil || model.saving)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(picked ? .isSelected : [])
            .accessibilityIdentifier("conversation-voice-option")
            sampleButton
                .padding(.leading, 11)
        }
        .rowHairline(hidden: last, leading: Self.textLeading)
    }

    /// Play, a spinner while the sample comes, then Stop while it plays.
    private var sampleButton: some View {
        let mine = model.sampleVoice == voice
        let loading = mine && model.sampleLoading
        let playing = mine && model.samplePlaying
        return Button { model.toggleSample(voice: voice) } label: {
            Group {
                if loading {
                    Spinner(size: 14, color: Palette.fg)
                } else {
                    Image(systemName: playing ? "stop.fill" : "play.fill")
                        .romeFont(11, .semibold)
                        .foregroundStyle(Palette.fg)
                }
            }
            .frame(width: 34, height: 34)
            .background(loading || playing ? Palette.fillStrong : Palette.secondaryFill, in: Circle())
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressScaleStyle())
        .disabled(model.speaking == nil)
        .accessibilityLabel(loading ? Text("Loading the sample") : playing ? Text("Stop the sample") : Text("Play a sample of \(voice)"))
        .accessibilityIdentifier("conversation-voice-sample")
    }
}

/// The voice conversation's speed, as a segmented control: each speed a
/// segment, the picked one raised.
private struct SpeedPicker: View {
    let model: ConversationVoiceModel

    var body: some View {
        let current = model.speaking?.speed
        HStack(spacing: 0) {
            ForEach(VoiceSpeaking.speeds, id: \.self) { speed in
                let picked = speed == current
                Button { Task { await model.pick(speed: speed) } } label: {
                    Text(verbatim: VoiceSpeaking.speedText(speed))
                        .romeFont(15, picked ? .semibold : .regular, monospacedDigits: true)
                        .foregroundStyle(Palette.fg)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(maxWidth: .infinity, minHeight: 40)
                        .background {
                            if picked {
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(Palette.segmentThumb)
                                    .shadow(color: Palette.softShadow, radius: 2, y: 1)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(picked ? .isSelected : [])
                .accessibilityIdentifier("conversation-speed-option")
            }
        }
        .padding(3)
        .background(Palette.secondaryFill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .disabled(model.speaking == nil || model.saving)
        .animation(.easeOut(duration: 0.2), value: current)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Conversation speed")
        .accessibilityIdentifier("conversation-speed")
    }
}
