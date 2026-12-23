import AVFAudio
import PhotosUI
import SwiftUI

/// The capsule composer: a growing text field and one round control in
/// Send's place, as in ChatGPT and Claude. It is Send once there is something
/// to send; otherwise Stop while a turn runs, or the voice conversation where
/// one is offered; during a conversation, its end, which moves before Mute
/// while typed words wait to be sent.
struct Composer: View {
    @Binding var text: String
    let placeholder: String
    /// Set when `placeholder` names something: a long name is shortened to fit.
    var named: NamedPlaceholder? = nil
    var stopVisible = false
    var stopping = false
    @Binding var focused: Bool
    /// Photos and videos to send with the message; nil leaves out the +.
    var attachments: ComposerAttachments? = nil
    /// The chat's model, which the open field names and changes; nil where it
    /// picks none: a task chat, and a new chat before its first message.
    var model: ChatModel? = nil
    /// The instance's voice input; nil (demo data, previews) shows no control.
    var voiceInput: VoiceInputService? = nil
    /// The chat this field writes in, so voice input stopped by leaving it
    /// says why on return; nil keeps no such notice.
    var voiceKey: String? = nil
    /// Which field this is, for the voice input start's signpost. Chat and
    /// topic chats also offer a voice conversation; a task chat does not.
    var voiceField: VoiceInputField = .chat
    /// False while the field's chat is covered or hidden but still mounted
    /// (Chat under another section, a sheet, the drawer): listening stops.
    var onScreen = true
    /// False while the field writes in a thread or replies to one message. A
    /// voice conversation's turns go to the chat itself, where the thread
    /// would not show them, so none is offered then.
    var conversationHere = true
    /// Comments wait for the send: a message of comments alone is one too.
    var hasComments = false
    /// The chat that shows a voice conversation's words as they are heard.
    var voiceWords: VoiceConversationWords? = nil
    /// The instance's one voice conversation (`Workspace.voiceConversation`),
    /// wherever it talks; nil (demo data, previews) offers none. It outlives
    /// this field: leaving the chat does not end it.
    var call: VoiceConversationController? = nil
    /// A new topic chat's blank page, which has no chat yet: a voice
    /// conversation started here makes it. nil elsewhere.
    var newChat: NewChatConversation? = nil
    let onSend: () -> Void
    var onStop: () -> Void = {}

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false
    /// `ComposerModelPanel` is open over the field.
    @State private var choosingModel = false
    @State private var place = ComposerPlace()
    /// Under the screen's top edge and over the field, for `ComposerModelPanel`.
    private var roomAbove: CGFloat {
        let top = UIApplication.shared.connectedScenes.lazy.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.safeAreaInsets.top ?? 0
        return place.top - top - 16
    }
    /// Only the open field shows the model: a resting one stays plain.
    private var showsModel: Bool { model != nil && usesRows && !voice.active && !callHere && !showsBar }
    @State private var multiline = false
    @State private var composerWidth: CGFloat = 300
    @State private var editorHeight: CGFloat?
    @State private var overflows = false
    @State private var voice = VoiceInputController()
    @State private var press = HoldPress()
    /// The field takes speech instead of typing: see `showsBar`.
    @AppStorage(TalkMode.key) private var talks = false
    /// A finger is on the "Hold to talk" bar.
    @State private var pressing = false
    /// When a tap last stopped listening, to drop the second tap of a double tap.
    @State private var stoppedAt = Date.distantPast
    /// Edit asked for the keyboard while the last words come in.
    @State private var keepsKeyboard = false
    @State private var textHandle = ComposerTextHandle()
    @State private var choosingPhotos = false
    @State private var choosingFiles = false
    @State private var takingPhoto = false
    @State private var picked: [PhotosPickerItem] = []
    /// The text without what an input method is still composing (pinyin).
    @State private var committedText = ""
    /// The last tap on Send's place, to drop the second tap of a double tap.
    @State private var lastSlotTap: SlotTap?
    /// Whether Send's place took room as listening began: see `slotTakesRoom`.
    @State private var slotRoomListening = false
    /// The last send from this field, until its turn's Stop shows or
    /// `stopWait` passes: see `slotTakesRoom`.
    @State private var sentAt: Date?

    /// The + and Send sit on the text's last line, 36 pt tall.
    private var controlPadding: CGFloat {
        ComposerTextView.controlBottomPadding(height: 36, size: dynamicTypeSize)
    }

    /// From the field's bottom to the middle of the + and Send.
    private var controlMiddle: CGFloat { (usesRows ? 7 : controlPadding) + 18 }
    /// The same to the middle of the waveform, which a hold draws around the drop.
    private var waveformMiddle: CGFloat { holding ? HoldDrop.floor : controlMiddle }

    private var hasMedia: Bool { !(attachments?.images.isEmpty ?? true) }
    /// Something to send, ready or not: Send shows from the first letter,
    /// pinyin still being composed included, and waits while attachments load.
    private var hasDraft: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasMedia || hasComments || (attachments?.isPreparing ?? false)
    }
    private var canSend: Bool {
        guard !(attachments?.isPreparing ?? false) else { return false }
        // Sending waits for the spoken words to land.
        guard !voice.active else { return false }
        return !committedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasMedia || hasComments
    }

    /// The "Hold to talk" bar shows in place of typing. A tap on a draft above
    /// it opens the keyboard for that draft only. The bar stays while a touch
    /// on it is not yet a tap or a hold, although listening has begun.
    private var showsBar: Bool {
        showsVoiceInput && talks && !focused && (!voice.active || pressing && !holding)
    }
    /// The field draws that voice input listens, which the bar hides at first.
    private var showsListening: Bool { voice.active && !showsBar }
    /// Nothing is written, so the bar takes the text's own row.
    private var bareBar: Bool { showsBar && text.isEmpty }

    private var usesRows: Bool {
        if bareBar { return dynamicTypeSize.isAccessibilitySize }
        return showsBar || focused || multiline || text.contains("\n") || expanded || hasMedia || voice.active || callHere || dynamicTypeSize.isAccessibilitySize
    }

    /// The bar is held: the field is a panel with room for Cancel and Edit.
    private var holding: Bool { press.target != nil }
    /// Below the text: the controls' row, or a hold's circles and status.
    private var roomBelowText: CGFloat { holding ? 146 : usesRows ? 44 : 0 }

    private var shapeAnimation: Animation? {
        reduceMotion ? nil : .smooth(duration: 0.32, extraBounce: 0)
    }

    private var compactWidth: CGFloat {
        composerWidth - leadingInset(rows: false) - trailingInset(rows: false)
    }
    private var showsExpansion: Bool { (overflows || expanded) && !voice.active && !callHere && !showsBar }

    /// Where a voice conversation started here talks: the chat, or a blank
    /// page's draft until its chat is made.
    private var conversationKey: String? { voiceKey ?? newChat?.draft }

    /// The voice conversation talks in this field's chat: its capsule, Mute and End show here.
    private var callHere: Bool {
        Self.conversationTalksHere(running: call?.active ?? false, in: call?.chatId, chat: conversationKey)
    }

    /// Whether a voice conversation runs in `chat`, this field's. In another
    /// chat the field stays a plain one: Send for typed words, no Mute, no
    /// End (that chat and the line at the top of the page hold those).
    static func conversationTalksHere(running: Bool, in talking: String?, chat: String?) -> Bool {
        guard running, let chat else { return false }
        return talking == chat
    }

    /// Why this chat's last voice conversation ended on its own, if it did.
    private var callNotice: VoiceConversationStopReason? {
        guard let call, !call.active, let conversationKey, call.chatId == conversationKey else { return nil }
        return call.notice
    }

    /// Whether this field offers a voice conversation: Chat and topic chats,
    /// a new one's blank page included, on an instance that offers one,
    /// outside a thread or a reply.
    /// One at a time: none is offered while one runs in another chat.
    private var offersConversation: Bool {
        guard let call else { return false }
        return Self.offersConversation(field: voiceField, chat: conversationKey, available: voiceInput?.conversationAvailable ?? false, here: conversationHere, running: call.active)
    }

    static func offersConversation(field: VoiceInputField, chat: String?, available: Bool, here: Bool, running: Bool = false) -> Bool {
        field != .taskChat && chat != nil && available && here && !running
    }

    /// Voice input shows where the instance offers it, except while a voice
    /// conversation runs: it would take the conversation's microphone.
    private var showsVoiceInput: Bool { (voiceInput?.available ?? false) && !(call?.active ?? false) }

    private func leadingInset(rows: Bool) -> CGFloat { rows || attachments == nil ? 18 : 51 }
    /// 44 pt for each control on the line: Send's place while it takes room,
    /// and voice input. With neither, the text runs to the edge, as on the left.
    private func trailingInset(rows: Bool) -> CGFloat {
        let controls = (slotRoom ? 1 : 0) + (showsVoiceInput ? 1 : 0)
        guard !rows, controls > 0 else { return 18 }
        return 7 + 44 * CGFloat(controls)
    }

    var body: some View {
        VStack(spacing: 8) {
            if callHere, let call {
                VoiceConversationCapsule(state: call.state, muted: call.muted, level: call.level)
                    .transition(.opacity.combined(with: .scale(scale: 0.9, anchor: .bottom)))
            }
            field
        }
        .animation(shapeAnimation, value: callHere)
        .overlay(alignment: .topTrailing) {
            ZStack(alignment: .bottomTrailing) {
                if choosingModel, let model {
                    let room = roomAbove
                    let shortest = ComposerModelPanel.shortest
                    // A tap anywhere else closes it, and does nothing more.
                    Color.clear.contentShape(Rectangle())
                        .frame(width: 3000, height: 3000)
                        .offset(x: 1500, y: 1500)
                        .onTapGesture { choosingModel = false }
                        .accessibilityHidden(true)
                    ComposerModelPanel(model: model, maxHeight: min(ComposerModelPanel.tallest, max(room, shortest))) { choosingModel = false }
                        // Over a long draft with no room above it, it covers some of that.
                        .offset(y: max(0, shortest - room))
                        .transition(reduceMotion ? .opacity : .scale(scale: 0.3, anchor: .init(x: 0.7, y: 1.1)).combined(with: .opacity))
                }
            }
            .alignmentGuide(.top) { $0[.bottom] + 8 }
            .animation(reduceMotion ? .easeOut(duration: 0.15) : .smooth(duration: 0.26, extraBounce: 0.08), value: choosingModel)
        }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { place.top = $0 }
        .onChange(of: showsModel) { _, shows in if !shows { choosingModel = false } }
        .onChange(of: text) { choosingModel = false }
        .onChange(of: onScreen) { choosingModel = false }
        .sensoryFeedback(.selection, trigger: model?.store.pickingModel) { _, picking in picking != nil }
    }

    /// The notices, the photos, the text and its controls. The field is in
    /// three parts because the compiler gives up on one expression this long.
    private var fieldRows: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let notice = voice.notice {
                VoiceInputNotice(stop: notice)
                    .padding(.top, 10)
                    .padding(.horizontal, 18)
            } else if let stop = callNotice {
                VoiceConversationNotice(reason: stop)
                    .padding(.top, 10)
                    .padding(.horizontal, 18)
            }
            if let attachments, !attachments.images.isEmpty || attachments.isPreparing {
                ComposerThumbnails(attachments: attachments)
                    .padding(.top, 10)
                    .padding(.leading, 12)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
            // One editor and one set of controls retain focus and move through the morph.
            ComposerTextView(
                text: $text,
                focused: $focused,
                placeholder: placeholder,
                named: named,
                onPasteImages: attachments.map { attachments in
                    { providers in Task { await attachments.add(providers: providers) } }
                },
                committedText: $committedText,
                handle: textHandle,
                editable: !voice.active,
                keepsKeyboard: voice.active && keepsKeyboard,
                onReturn: returnSends,
                onEdit: {
                    voice.edited(service: voiceInput, chat: voiceKey)
                    call?.edited(in: conversationKey)
                },
                expanded: expanded && !holding,
                compactWidth: compactWidth,
                onMeasure: { multiple, height, overflow in
                    var transaction = Transaction()
                    transaction.disablesAnimations = editorHeight == nil || !onScreen
                    withTransaction(transaction) {
                        if multiline != multiple { multiline = multiple }
                        if editorHeight == nil || abs((editorHeight ?? 0) - height) > 0.5 { editorHeight = height }
                        if overflows != overflow { overflows = overflow }
                        if !overflow { expanded = false }
                    }
                }
            )
            .frame(height: editorHeight)
            .padding(.leading, leadingInset(rows: usesRows))
            .padding(.trailing, trailingInset(rows: usesRows))
            .opacity(bareBar ? 0 : 1)
            .allowsHitTesting(!bareBar)
            .accessibilityHidden(bareBar)
            .padding(.bottom, roomBelowText)
            // Below the + and the controls, which keep their taps. It stays for
            // the whole touch: gone, it would lose the finger.
            .overlay(alignment: .bottom) {
                talkBar
            }
            .overlay(alignment: .bottomLeading) {
                if let attachments {
                    plusMenu(attachments)
                        .opacity(holding ? 0 : 1)
                        .padding(.leading, 7)
                        .padding(.bottom, usesRows ? 7 : controlPadding)
                }
            }
            .overlay(alignment: .bottom) {
                if voice.state == .listening {
                    VoiceInputWaveform(meter: voice.meter, middle: holding ? 46 : nil)
                        // The bar still shows until the touch is a tap or a hold.
                        .opacity(showsBar ? 0 : press.target == .cancel ? 0.35 : 1)
                        .padding(.horizontal, holding ? 18 : 96)
                        .padding(.bottom, waveformMiddle - VoiceInputWaveform.height / 2)
                        .allowsHitTesting(false)
                }
            }
            .overlay(alignment: .bottom) {
                if let target = press.target {
                    HoldStatus(target: target)
                        // Its middle is the circles' middle.
                        .padding(.bottom, HoldDrop.floor - ReleaseTarget.editSpot.y - HoldStatus.height / 2)
                        .transition(.opacity)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                HStack(spacing: 0) {
                    Button {
                        expanded.toggle()
                    } label: {
                        Image(systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                            .romeFont(15, .medium)
                            .foregroundStyle(Palette.sub)
                            .frame(width: 36, height: 36)
                    }
                    .accessibilityLabel(expanded ? String(localized: "Collapse input") : String(localized: "Expand input"))
                    .accessibilityIdentifier("composer-expand")
                    .opacity(showsExpansion ? 1 : 0)
                    .frame(width: showsExpansion ? 44 : 0)
                    .clipped()
                    .allowsHitTesting(showsExpansion)
                    .accessibilityHidden(!showsExpansion)
                    if showsModel, let model {
                        ComposerModelButton(model: model, open: $choosingModel)
                            .frame(height: 36)
                            .transition(.opacity)
                    }
                    HStack(spacing: 8) { controls }
                }
                // Clear of the +.
                .padding(.leading, 51)
                // The name put in as the field opens moves with the field:
                // alone it would hang under its edge until that settles. As
                // wide as the field, or the name would slide in from the side.
                .frame(maxWidth: .infinity, alignment: .trailing)
                .geometryGroup()
                .padding(.trailing, 7)
                .padding(.bottom, usesRows ? 7 : controlPadding)
            }
        }
    }

    @ViewBuilder private var talkBar: some View {
        if let voiceInput, showsBar || pressing {
            HoldToTalkBar(shown: showsBar) { touch in
                touched(touch, voiceInput)
            } onActivate: {
                listen(voiceInput)
            }
            // Between the controls: a finger that goes down at the field's
            // edge has no room to slide to Cancel or Edit.
            .padding(.horizontal, 51)
            // Its middle is the controls' middle.
            .padding(.bottom, controlMiddle - HoldToTalkBar.height / 2)
            .transition(.opacity)
        }
    }

    /// The rows on their glass, or on a hold's solid panel with its drop.
    private var fieldSurface: some View {
        fieldRows
        .frame(minHeight: ComposerTextView.minHeight)
        .onChange(of: text.isEmpty) { _, empty in if empty { expanded = false } }
        // Solid during a hold: Cancel and Edit must not mix with the chat behind.
        .background {
            RoundedRectangle(cornerRadius: 25, style: .continuous).fill(Palette.holdPanel).opacity(holding ? 1 : 0)
        }
        // Frosted glass: the transcript behind blurs out so the placeholder
        // reads. In light the glass alone barely parts from the page, so it
        // keeps an edge. Not interactive: a tall field opens the + menu over
        // itself, and interactive glass takes the tap meant for the menu.
        .glassSurface(RoundedRectangle(cornerRadius: 25, style: .continuous), frost: Frost.composer)
        .overlay(RoundedRectangle(cornerRadius: 25, style: .continuous).strokeBorder(Palette.hair, lineWidth: 0.5))
        .shadow(color: holding ? Palette.cardShadow : Palette.softShadow, radius: holding ? 18 : 7, x: 0, y: 4)
        .overlay(alignment: .bottom) {
            if let target = press.target {
                HoldDrop(motion: press.motion, target: target)
                    .offset(y: HoldDrop.inset - HoldDrop.floor)
                    .transition(.asymmetric(insertion: .identity, removal: .opacity))
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { composerWidth = $0 }
    }

    /// The field itself, with what it animates, listens to and presents.
    private var field: some View {
        fieldSurface
        .animation(shapeAnimation, value: usesRows)
        .animation(shapeAnimation, value: holding)
        .animation(shapeAnimation, value: showsBar)
        .animation(shapeAnimation, value: showsExpansion)
        .animation(shapeAnimation, value: expanded)
        .animation(shapeAnimation, value: editorHeight)
        // The main Chat stays mounted under other sections, so it asks again on each return.
        .task(id: onScreen) { if onScreen { await voiceInput?.refresh() } }
        // A field mounted hidden, such as the main Chat under another section,
        // arrives when it shows.
        .onAppear {
            guard onScreen else { return }
            voice.arrive(service: voiceInput, chat: voiceKey)
            // Back in the chat a voice conversation talks in, perhaps with a new store.
            call?.attach(words: voiceWords, in: conversationKey)
        }
        // A voice conversation goes on when its field leaves: only its own notice may go.
        .onDisappear {
            voice.leave(service: voiceInput, chat: voiceKey)
            call?.left(conversationKey)
        }
        .onChange(of: showsListening) { voice.stateShown() }
        .onChange(of: voice.state) { _, state in
            guard state == .idle else { return }
            // Listening may stop by itself with the finger still down.
            press.drop()
            keepsKeyboard = false
        }
        .onChange(of: press.target) { _, target in voice.cancelling = target == .cancel }
        .sensoryFeedback(trigger: press.target) { _, target in
            guard target != nil else { return nil }
            return .impact(weight: .light)
        }
        .onChange(of: stopVisible) { _, shows in if shows { sentAt = nil } }
        .task(id: sentAt) {
            guard let sent = sentAt else { return }
            try? await Task.sleep(for: .seconds(Self.stopWait))
            if sentAt == sent { sentAt = nil }
        }
        .onChange(of: onScreen) { _, now in
            if now {
                voice.arrive(service: voiceInput, chat: voiceKey)
                call?.attach(words: voiceWords, in: conversationKey)
            } else {
                voice.leave(service: voiceInput, chat: voiceKey)
                call?.left(conversationKey)
                expanded = false
            }
        }
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: canSend)
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: hasDraft)
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: stopVisible)
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: sentAt)
        .animation(.spring(response: 0.35, dampingFraction: 0.85), value: attachments?.images.count)
        .photosPicker(
            isPresented: $choosingPhotos,
            selection: $picked,
            maxSelectionCount: max(1, attachments?.remaining ?? 1),
            matching: .any(of: [.images, .videos])
        )
        .onChange(of: picked) { _, items in
            guard !items.isEmpty, let attachments else { return }
            picked = []
            // A draft may have taken some or all slots while the picker was open.
            let taken = attachments.reserve(items.count)
            Task {
                if await !attachments.fill(reserved: taken, library: items) { attachments.failed = .library }
            }
        }
        // Any file but a package, which is a folder.
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            guard let urls = try? result.get(), !urls.isEmpty, let attachments else { return }
            Task { await attachments.add(files: urls) }
        }
        .alert("Couldn’t add all attachments", isPresented: Binding(get: { attachments?.failed != nil }, set: { if !$0 { attachments?.failed = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            if attachments?.failed == .files || attachments?.hasFiles == true {
                Text("One message takes up to four photos or videos, and 90 MB in all. Each file can be up to 80 MB.")
            } else if attachments?.isFull == true {
                Text("You can send up to four photos or videos at a time. Remove one to add another.")
            } else {
                Text("Try another photo or a shorter video. Each video must be 20 MB or less after compression.")
            }
        }
        .fullScreenCover(isPresented: $takingPhoto) {
            CameraPicker { image in
                guard let attachments else { return }
                Task { await attachments.add(images: [image]) }
            }
            .ignoresSafeArea()
        }
    }

    /// Return on a hardware keyboard while listening: listening ends, and the
    /// message is sent once the last words are in. Shift-Return does nothing.
    private var returnSends: (() -> Void)? {
        guard voice.active else { return nil }
        return sendWhenHeard
    }

    private func sendWhenHeard() {
        // During a hold, the finger decides what happens to the words.
        guard !voice.holding else { return }
        stopAndSend(needsWords: false)
    }

    private func stopAndSend(needsWords: Bool) {
        voice.stopAndSend(needsWords: needsWords) {
            guard !(attachments?.isPreparing ?? false),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasMedia || hasComments
            else { return }
            voice.edited(service: voiceInput, chat: voiceKey)
            call?.edited(in: conversationKey)
            sentAt = .now
            onSend()
            backToBar()
        }
    }

    /// A send ends the typing that Edit or a tap on the draft began.
    private func backToBar() {
        if talks, showsVoiceInput { focused = false }
    }

    /// Voice input, and Send's place: Send, or the turn's stop, or the voice
    /// conversation. During a voice conversation: Mute, and its end in Send's
    /// place; typed words to send put Send there and End before Mute.
    @ViewBuilder private var controls: some View {
        if callHere, let call {
            Group {
                // Before Mute, so the first typed letter leaves Mute where it was.
                if hasDraft {
                    VoiceConversationEndButton(prominent: false) { tapSlot(.end) { call.end() } }
                }
                VoiceConversationMuteButton(muted: call.muted) { call.toggleMute() }
                slot
            }
            .transition(.scale.combined(with: .opacity))
        } else {
            if showsVoiceInput {
                VoiceInputButton(state: showsBar ? .idle : voice.state, talks: showsBar) {
                    if voice.active { stopByTap() } else { switchMode() }
                }
                .opacity(holding ? 0 : 1)
            }
            slot
                .opacity(holding ? 0 : 1)
        }
    }

    /// Between typing and the "Hold to talk" bar.
    private func switchMode() {
        // The second tap of a double tap on the stop, which was here.
        guard Date().timeIntervalSince(stoppedAt) >= Self.slotDoubleTap else { return }
        let change = {
            let toBar = !showsBar
            talks = toBar
            focused = !toBar
        }
        // An empty Send's place folds away as Stop ends a task chat's turn,
        // which can bring the switch under the second tap of a double tap.
        if slotRoom { change() } else { tapSlot(.listen, change) }
    }

    private func listen(_ voiceInput: VoiceInputService) {
        // The spoken words would take the place of a draft or a share that
        // comes in while they are heard.
        guard attachments?.draftSettled ?? true else { return }
        // A conversation's old notice would hide what listening says.
        call?.edited(in: conversationKey)
        slotRoomListening = slotRoom
        voice.start(service: voiceInput, chat: voiceKey, field: voiceField, text: $text, handle: textHandle)
    }

    private func stopByTap() {
        stoppedAt = .now
        // Send may take the stop's place under the second tap of a double tap.
        if slotRoom { voice.stop() } else { tapSlot(.listen) { voice.stop() } }
    }

    /// The bar's touches. Listening starts as the finger goes down, so
    /// a hold keeps its first words; what the touch was shows once it ends.
    private func touched(_ touch: HoldToTalkBar.Touch, _ voiceInput: VoiceInputService) {
        switch touch {
        case .at(let travel, let time, let start):
            if press.isUp {
                pressing = true
                press.start = start
                pressed(at: time, voiceInput)
            }
            press.move(to: travel)
        case .lifted(let travel, let time):
            pressing = false
            press.move(to: travel)
            guard let release = press.end(at: time) else { return }
            released(release, voiceInput)
        case .cancelled:
            pressing = false
            // The words so far stay in the field, unsent.
            if press.end() != nil { voice.stop() }
        }
    }

    private func pressed(at time: Date, _ voiceInput: VoiceInputService) {
        // The system's question takes the touch, so a first tap asks as it
        // lifts, and a first hold asks instead of listening.
        let asks = VoiceAudioSources.asksFirst
        if !asks {
            listen(voiceInput)
            // A draft not back yet, or no socket to listen on.
            guard voice.active else {
                press.begin { false }
                return press.drop()
            }
        }
        press.begin(at: time) {
            if asks { Task { await askForMicrophone(voiceInput) } }
            guard voice.state == .listening else { return false }
            voice.holding = true
            MicrophoneChoice.allowHaptics()
            return true
        }
    }

    private func released(_ release: HoldPress.Release, _ voiceInput: VoiceInputService) {
        switch release {
        case .tap:
            voice.holding = false
            if !voice.active { listen(voiceInput) }
        case .hold(let target):
            switch target {
            case .send:
                // The words wait in the field for the attachment they belong with.
                if attachments?.isPreparing ?? false { voice.stop() } else { stopAndSend(needsWords: true) }
            case .cancel:
                voice.discard(service: voiceInput, chat: voiceKey, text: $text, handle: textHandle)
            case .edit:
                keepsKeyboard = true
                focused = true
                voice.stop()
            }
        }
    }

    /// A first hold: the finger has left by the time the guardian answers, so
    /// an allowed microphone waits for the next one. A refused one says why.
    private func askForMicrophone(_ voiceInput: VoiceInputService) async {
        if await !AVAudioApplication.requestRecordPermission() { listen(voiceInput) }
    }

    /// What Send's place holds now: see `slotControl`.
    private var slotHolds: SlotControl? {
        Self.slotControl(hasDraft: hasDraft, turnRuns: stopVisible, listening: voice.active, offersConversation: offersConversation, inConversation: callHere)
    }
    /// Whether Send's place takes room now: see `slotTakesRoom`.
    private var slotRoom: Bool {
        Self.slotTakesRoom(holding: slotHolds, listening: voice.active, roomAtStart: slotRoomListening, awaitingStop: sentAt != nil)
    }

    /// Send's place: see `slotControl` and `slotTakesRoom`.
    @ViewBuilder private var slot: some View {
        if slotRoom { slotContent }
    }

    @ViewBuilder private var slotContent: some View {
        switch slotHolds {
        case .send:
            sendButton
        case .stop:
            Button { tapSlot(.stop, onStop) } label: {
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .fill(Palette.bg)
                    .frame(width: 12, height: 12)
                    .frame(width: 36, height: 36)
                    .background(Palette.fg, in: Circle())
                    .opacity(stopping ? 0.5 : 1)
            }
            .disabled(stopping)
            .accessibilityLabel("Stop")
            .buttonStyle(PressScaleStyle(scale: 0.9))
            .transition(.scale.combined(with: .opacity))
        case .voice:
            if let voiceInput, voiceKey != nil || newChat != nil {
                VoiceConversationButton {
                    tapSlot(.voice) {
                        focused = false
                        // Listening's old notice would hide what the conversation says.
                        voice.edited(service: voiceInput, chat: voiceKey)
                        if let voiceKey {
                            call?.start(service: voiceInput, chat: voiceKey, words: voiceWords)
                        } else if let newChat {
                            call?.start(service: voiceInput, draft: newChat.draft, makeChat: newChat.make)
                        }
                    }
                }
                .transition(.scale.combined(with: .opacity))
            }
        case .end:
            if let call {
                VoiceConversationEndButton { tapSlot(.end) { call.end() } }
            }
        case nil:
            // Listening, or a send waiting for its Stop, keeps the room: see `slotTakesRoom`.
            Color.clear
                .frame(width: 36, height: 36)
                .accessibilityHidden(true)
        case .listen:
            // Voice input's and the switch's own taps: never held here.
            EmptyView()
        }
    }

    /// What Send's place holds: Send once there is something to send, during
    /// a voice conversation too; otherwise the conversation's end while one
    /// talks in this chat, Stop while a turn runs, or the voice conversation
    /// where one is offered. While listening, the field's stop is the voice
    /// control's, and an empty field holds nothing here.
    static func slotControl(hasDraft: Bool, turnRuns: Bool, listening: Bool, offersConversation: Bool, inConversation: Bool = false) -> SlotControl? {
        if hasDraft { return .send }
        // A voice conversation stops Rome itself, by talking over it.
        if inConversation { return .end }
        if listening { return nil }
        if turnRuns { return .stop }
        return offersConversation ? .voice : nil
    }

    /// Whether Send's place takes room. Only what it holds does: an empty
    /// place folds away, so voice input sits at the edge and moves aside as
    /// Send shows, as on the web. Listening keeps the room the place had when
    /// it began (`roomAtStart`), so voice input stays under the finger that
    /// stops it: words heard bring no Send into an empty place, and where Stop
    /// or the conversation stood, an empty place of the same size stays.
    /// A send keeps the room until its turn's Stop shows (`awaitingStop`): a
    /// task chat marks its turn running only once the server has the message,
    /// and voice input would slide to the edge and back, with Stop arriving
    /// under a tap meant for it.
    static func slotTakesRoom(holding: SlotControl?, listening: Bool, roomAtStart: Bool, awaitingStop: Bool = false) -> Bool {
        listening ? roomAtStart : holding != nil || awaitingStop
    }

    /// How long a send keeps Send's place for its turn's Stop.
    static let stopWait: TimeInterval = 3

    private var sendButton: some View {
        Button {
            tapSlot(.send) {
                voice.edited(service: voiceInput, chat: voiceKey)
                call?.edited(in: conversationKey)
                sentAt = .now
                onSend()
                backToBar()
            }
        } label: {
            Image(systemName: "arrow.up")
                .romeFont(16, .bold)
                .foregroundStyle(.white)
                .frame(width: 36, height: 36)
                .background(Palette.primary, in: Circle())
                .opacity(canSend ? 1 : 0.35)
        }
        .disabled(!canSend)
        .accessibilityLabel("Send")
        .accessibilityIdentifier("send")
        .buttonStyle(PressScaleStyle(scale: 0.9))
        .transition(.scale.combined(with: .opacity))
    }

    /// Runs a tap on Send's place, unless it is the second tap of a double
    /// tap: what the first tap did changed the control there, so the second
    /// would stop the turn a send started, or end the conversation a tap began.
    private func tapSlot(_ control: SlotControl, _ act: () -> Void) {
        let now = Date()
        guard !Self.dropsSlotTap(control, at: now, after: lastSlotTap) else { return }
        lastSlotTap = SlotTap(control: control, at: now)
        act()
    }

    /// What Send's place holds, and `listen` for voice input once the place
    /// has folded away beside it: see `slotTakesRoom`.
    enum SlotControl { case send, stop, voice, end, listen }

    struct SlotTap {
        let control: SlotControl
        let at: Date
    }

    /// How soon after a tap on Send's place a tap on what replaced it is dropped.
    static let slotDoubleTap: TimeInterval = 0.6

    /// Whether a tap on `control` at `at` is the second tap of a double tap on
    /// Send's place: a different control there, this soon after the last tap.
    static func dropsSlotTap(_ control: SlotControl, at: Date, after last: SlotTap?) -> Bool {
        guard let last, last.control != control else { return false }
        return at.timeIntervalSince(last.at) < slotDoubleTap
    }

    private func plusMenu(_ attachments: ComposerAttachments) -> some View {
        Menu {
            Button {
                takingPhoto = true
            } label: {
                Label("Take photo", systemImage: "camera")
            }
            .disabled(attachments.isFull || !UIImagePickerController.isSourceTypeAvailable(.camera))
            Button {
                #if DEBUG
                if let photo = Self.libraryStandIn {
                    Task { await attachments.add(data: [photo]) }
                    return
                }
                #endif
                choosingPhotos = true
            } label: {
                Label("Choose from library", systemImage: "photo.on.rectangle")
            }
            .disabled(attachments.isFull)
            Button {
                choosingFiles = true
            } label: {
                Label("Choose files", systemImage: "folder")
            }
        } label: {
            Image(systemName: "plus")
                .romeFont(17, .medium)
                .foregroundStyle(Palette.sub)
                .frame(width: 36, height: 36)
                .contentShape(Circle())
        }
        // The camera would cover the voice controls while they listen.
        .disabled(voice.active || callHere)
        .accessibilityLabel("Add photos or files")
    }

    #if DEBUG
    /// With ROME_LIBRARY_PHOTO=1, Choose from library adds this photo instead
    /// of opening the system picker. The picker runs in another process and
    /// fails now and then on a busy CI simulator, so the UI tests that check
    /// the + use this; ComposerLibraryPickerTests keeps the real picker.
    private static let libraryStandIn: Data? = {
        guard ProcessInfo.processInfo.environment["ROME_LIBRARY_PHOTO"] == "1" else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64), format: format).jpegData(withCompressionQuality: 0.9) { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
    }()
    #endif
}

/// A new topic chat's blank page, for a voice conversation started on it:
/// `draft` keys the page until `make` makes its chat, which answers the chat
/// and where its words show, or nil when it could not.
struct NewChatConversation {
    let draft: String
    let make: @MainActor () async -> (chat: String, words: VoiceConversationWords?)?
}

struct VideoThumbnail: View {
    let frame: CGImage?
    let side: CGFloat

    var body: some View {
        Palette.fill
            .frame(width: side, height: side)
            .overlay {
                if let frame {
                    Image(decorative: frame, scale: 1).resizable().scaledToFill()
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay {
                Image(systemName: "video.fill")
                    .romeFont(14, .medium)
                    .foregroundStyle(.white)
                    .frame(width: 30, height: 30)
                    .background(.black.opacity(0.6), in: Circle())
            }
            .accessibilityElement()
            .accessibilityLabel("Video")
    }
}

/// A file that is not a photo or a video, by its icon and name.
struct FileNameLabel: View {
    let name: String
    let size: CGFloat
    let lines: Int

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: ChatOutputType(name: name, kind: FileKind(name: name)).symbol)
                .romeFont(size + 4, .medium)
                .foregroundStyle(Palette.sub)
            Text(verbatim: name)
                .romeFont(size, .medium)
                .foregroundStyle(Palette.fg)
                .lineLimit(lines)
                .truncationMode(.middle)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: name))
    }
}

/// The attachments waiting in the composer, each with an ×.
private struct ComposerThumbnails: View {
    let attachments: ComposerAttachments

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(attachments.images) { image in
                    ZStack(alignment: .topTrailing) {
                        if let file = image.file {
                            FileNameLabel(name: file.name, size: 13, lines: 2)
                                .padding(.horizontal, 12)
                                .frame(width: 180, height: 64, alignment: .leading)
                                .background(Palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        } else if image.isVideo {
                            VideoThumbnail(frame: image.thumbnail, side: 64)
                        } else {
                            Group {
                                if let thumbnail = image.thumbnail {
                                    Image(decorative: thumbnail, scale: 1).resizable().scaledToFill()
                                } else {
                                    Palette.fill
                                }
                            }
                            .frame(width: 64, height: 64)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .accessibilityLabel("Photo")
                        }
                        Button {
                            withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) { attachments.remove(image.id) }
                        } label: {
                            Image(systemName: "xmark")
                                .romeFont(9, .bold)
                                .foregroundStyle(.white)
                                .frame(width: 20, height: 20)
                                .background(.black.opacity(0.6), in: Circle())
                                .frame(width: 32, height: 32)
                                .contentShape(Rectangle())
                        }
                        .offset(x: 8, y: -8)
                        .accessibilityLabel(image.file != nil ? Text("Remove file") : image.isVideo ? Text("Remove video") : Text("Remove photo"))
                    }
                    .transition(.scale.combined(with: .opacity))
                }
                ForEach(0..<(attachments.preparing + attachments.copying), id: \.self) { _ in
                    Palette.fill
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay { Spinner(size: 14, color: Palette.sub) }
                }
            }
            .padding(.top, 8)
            .padding(.trailing, 12)
        }
        .scrollIndicators(.hidden)
    }
}

/// The system camera, for one photo.
struct CameraPicker: UIViewControllerRepresentable {
    let onPhoto: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker

        init(parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onPhoto(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.dismiss()
        }
    }
}

/// Where the composer's top edge is on the screen. Not observed: it moves with
/// each frame of the keyboard, and only an opening list reads it.
@MainActor
private final class ComposerPlace {
    var top: CGFloat = 0
}
