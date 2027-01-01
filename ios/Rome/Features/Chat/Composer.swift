import AVFAudio
import PhotosUI
import SwiftUI

/// The capsule composer: a growing text field and one round control in
/// Send's place, as in ChatGPT and Claude. It is Send once there is something
/// to send; otherwise Stop while a turn runs. During a voice conversation in
/// its chat it stays a plain field without voice input or Stop: the call's
/// controls are in the chat's header (`VoiceConversationCard`).
struct Composer: View {
    @Binding var text: String
    let placeholder: String
    /// Set when `placeholder` names something: a long name is shortened to fit.
    var named: NamedPlaceholder? = nil
    /// What the guardian may well write next, offered while the field is empty.
    var suggestion: String? = nil
    var stopVisible = false
    var stopping = false
    @Binding var focused: Bool
    /// Photos and videos to send with the message; nil leaves out the +.
    var attachments: ComposerAttachments? = nil
    /// The chat's model, which the open field names and changes; nil where it
    /// picks none: a task chat, and a new chat before its first message.
    var model: ChatModel? = nil
    /// The chat's working folders, which the + menu names; nil leaves them
    /// out: a task chat, and a new chat, whose blank page shows them.
    var folders: ChatFolders? = nil
    /// Opens the list of working folders.
    var onFolders: () -> Void = {}
    /// The instance's voice input; nil (demo data, previews) shows no control.
    var voiceInput: VoiceInputService? = nil
    /// The chat this field writes in, so voice input stopped by leaving it
    /// says why on return; nil keeps no such notice.
    var voiceKey: String? = nil
    /// Which field this is, for the voice input start's signpost.
    var voiceField: VoiceInputField = .chat
    /// False while the field's chat is covered or hidden but still mounted
    /// (Chat under another section, a sheet, the drawer): listening stops.
    var onScreen = true
    /// Comments wait for the send: a message of comments alone is one too.
    var hasComments = false
    /// The chat that shows a voice conversation's words as they are heard.
    var voiceWords: VoiceConversationWords? = nil
    /// The instance's one voice conversation (`Workspace.voiceConversation`),
    /// wherever it talks; nil in previews. It outlives this field: leaving the
    /// chat does not end it.
    var call: VoiceConversationController? = nil
    /// Counts taps on the header's phone (`ChatHeader.onCall`): each starts a
    /// voice conversation in this field's chat.
    var callRequests = 0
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
        place.field.minY - (Self.window?.safeAreaInsets.top ?? 0) - 16
    }
    private static var window: UIWindow? {
        UIApplication.shared.connectedScenes.lazy.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
    }
    /// Only the open field shows the model: a resting one stays plain.
    private var showsModel: Bool { model != nil && usesRows && !voice.active && !callHere && !press.motion.aloft }
    @State private var multiline = false
    @State private var composerWidth: CGFloat = 300
    @State private var editorHeight: CGFloat?
    @State private var overflows = false
    @State private var voice = VoiceInputController()
    @State private var press = HoldPress()
    @State private var haptic = UIImpactFeedbackGenerator(style: .light)
    /// The touch on the microphone went down while it listened: it stops it.
    @State private var pressStops = false
    /// The keyboard was up as listening began, or Edit asked for it.
    @State private var keepsKeyboard = false
    /// Listening ended by a tap, and nothing was sent since: see `HoldHint`.
    @State private var tapDictated = false
    @State private var hint: LocalizedStringKey?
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

    /// The suggestion, while the field offers it. It waits for the saved
    /// draft, which comes back only into an empty field.
    private var offered: String? {
        text.isEmpty && !hasDraft && !voice.active && !callHere && (attachments?.draftSettled ?? true) ? suggestion : nil
    }

    private var usesRows: Bool {
        focused || multiline || text.contains("\n") || expanded || hasMedia || voice.active || dynamicTypeSize.isAccessibilitySize
            || press.motion.aloft && !reduceMotion
    }

    /// A finger holds the microphone or the field: the field has moved up, and
    /// `HoldArcView` is under it.
    private var holding: Bool { press.target != nil }
    /// The target the finger feels: none until the microphone runs. A hold on
    /// the field starts the microphone itself, and a haptic played as the audio
    /// session changes to recording can get lost.
    private var feltTarget: ReleaseTarget? { voice.capturing ? press.target : nil }
    /// A hold whose words are heard: the arc may come up before the microphone runs.
    private var hears: Bool { holding && voice.capturing }
    /// Holding the field talks while it is empty and no keyboard is up, with
    /// or without attachments. Otherwise a long press there is the system's:
    /// paste, selection, moving the cursor. On an iPad it always is, for the
    /// Pencil writes in an empty field and other apps drop text on it. A draft
    /// still on its way would be sent with the words.
    private var fieldHolds: Bool {
        showsVoiceInput && !voice.active && text.isEmpty && !focused && (attachments?.draftSettled ?? true)
            && UIDevice.current.userInterfaceIdiom == .phone
    }

    private var shapeAnimation: Animation? {
        reduceMotion ? nil : .smooth(duration: 0.32, extraBounce: 0)
    }
    /// As long as `HoldMotion` takes to bring the hold area up and down.
    private var holdAnimation: Animation? {
        reduceMotion ? nil : .smooth(duration: holding ? 0.48 : 0.42, extraBounce: 0)
    }

    private var compactWidth: CGFloat {
        composerWidth - leadingInset(rows: false) - trailingInset(rows: false)
    }
    private var showsExpansion: Bool { (overflows || expanded) && !voice.active }

    /// Where a voice conversation started here talks: the chat, or a blank
    /// page's draft until its chat is made.
    private var conversationKey: String? { voiceKey ?? newChat?.draft }

    /// The voice conversation talks in this field's chat.
    private var callHere: Bool {
        Self.conversationTalksHere(running: call?.active ?? false, in: call?.chatId, chat: conversationKey)
    }

    /// The call's card is open in the header.
    private var callCardOpen: Bool { callHere && !(call?.folded ?? true) }

    private func foldCall() {
        if callHere, onScreen { call?.setFolded(true) }
    }

    /// Whether a voice conversation runs in `chat`, not in another one.
    static func conversationTalksHere(running: Bool, in talking: String?, chat: String?) -> Bool {
        guard running, let chat else { return false }
        return talking == chat
    }

    /// Why this chat's last voice conversation ended on its own, if it did.
    private var callNotice: VoiceConversationStopReason? {
        guard let call, !call.active, let conversationKey, call.chatId == conversationKey else { return nil }
        return call.notice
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
        field
        .animation(shapeAnimation, value: callHere)
        // The keyboard and the call's card never share the screen: together
        // they would leave no room for the chat. The keyboard may be up for a
        // question's text field in the chat too.
        .onChange(of: focused) { _, now in if now { foldCall() } }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in foldCall() }
        .onChange(of: callCardOpen) { _, open in
            guard open, onScreen else { return }
            focused = false
            // Nor do the card and an expanded field.
            expanded = false
            Keyboard.dismiss()
        }
        .modifier(HoldLift(room: holding ? press.motion.arc.room : 0))
        .animation(holdAnimation, value: holding)
        .background(alignment: .bottom) {
            if press.motion.shows {
                HoldArcView(motion: press.motion, target: press.target)
                    .offset(y: press.motion.arc.rest + HoldArcView.below)
            }
        }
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
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { place.field = $0 }
        .onChange(of: showsModel) { _, shows in if !shows { choosingModel = false } }
        .onChange(of: text) { choosingModel = false }
        .onChange(of: onScreen) { choosingModel = false }
        .onChange(of: callRequests) { requestConversation() }
        // Read as the chat shows, so the + menu names them as it opens.
        .task(id: onScreen ? folders?.chatId : nil) { if onScreen { await folders?.read() } }
        .sensoryFeedback(.selection, trigger: model?.store.pickingModel) { _, picking in picking != nil }
    }

    /// The field itself, with what it starts and stops. It is built in parts,
    /// `fieldBox`, `column`, `editor` and `controlRow`, because the compiler
    /// gives up on it as one expression.
    private var field: some View {
        fieldBox
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { composerWidth = $0 }
        .animation(shapeAnimation, value: usesRows)
        .animation(holdAnimation, value: holding)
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
        .onChange(of: voice.state) { _, state in
            voice.stateShown()
            guard state == .idle else { return }
            // Listening may stop by itself with the finger still down.
            press.drop()
            keepsKeyboard = false
        }
        .onChange(of: press.target) { _, target in voice.cancelling = target == .cancel }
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
                hint = nil
            }
        }
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: canSend)
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: hasDraft)
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: stopVisible)
        .animation(.spring(response: 0.3, dampingFraction: 0.8), value: offered)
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

    /// The field's surface under its contents.
    private var fieldBox: some View {
        column
        .frame(minHeight: ComposerTextView.minHeight)
        .onChange(of: text.isEmpty) { _, empty in if empty { expanded = false } }
        // Solid during a hold, like the arc under it: they lie over the chat.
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
        .onChange(of: feltTarget) { _, target in feel(target) }
    }

    /// Not `sensoryFeedback`, which cannot wake the Taptic Engine ahead of time.
    private func feel(_ target: ReleaseTarget?) {
        guard target != nil else { return }
        haptic.impactOccurred()
        haptic.prepare()
    }

    /// The notices, the photos, the text and its controls.
    private var column: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let notice = voice.notice {
                VoiceInputNotice(stop: notice)
                    .padding(.top, 10)
                    .padding(.horizontal, 18)
            } else if let stop = callNotice {
                VoiceConversationNotice(reason: stop)
                    .padding(.top, 10)
                    .padding(.horizontal, 18)
            } else if let hint {
                HoldHintLine(text: hint) {
                    HoldHint().learned()
                    self.hint = nil
                }
                .padding(.top, 4)
                .padding(.leading, 18)
                .padding(.trailing, 8)
            }
            if let attachments, !attachments.images.isEmpty || attachments.isPreparing {
                ComposerThumbnails(attachments: attachments)
                    .padding(.top, 10)
                    .padding(.leading, 12)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
            editor
            .overlay(alignment: .bottomLeading) {
                if let attachments {
                    plusMenu(attachments)
                        .opacity(holding ? 0 : 1)
                        .padding(.leading, 7)
                        .padding(.bottom, usesRows ? 7 : controlPadding)
                }
            }
            .overlay(alignment: .bottom) { waveform }
            .overlay(alignment: .bottomTrailing) { controlRow }
        }
    }

    // One editor and one set of controls retain focus and move through the morph.
    private var editor: some View {
        ComposerTextView(
            text: $text,
            focused: $focused,
            placeholder: hears ? String(localized: "Listening") : offered ?? placeholder,
            named: hears || offered != nil ? nil : named,
            label: hears ? nil : placeholder,
            onPasteImages: attachments.map { attachments in
                { providers in Task { await attachments.add(providers: providers) } }
            },
            committedText: $committedText,
            handle: textHandle,
            editable: !voice.active,
            keepsKeyboard: voice.active && keepsKeyboard,
            // Above the keyboard, a hold leaves the chat some room.
            lineCap: holding && keepsKeyboard ? 3 : nil,
            onReturn: returnSends,
            onEdit: {
                voice.edited(service: voiceInput, chat: voiceKey)
                call?.edited(in: conversationKey)
                hint = nil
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
        .overlay {
            HoldField(holds: fieldHolds, onDown: { haptic.prepare() }, onTap: { focused = true }) { touch in
                if let voiceInput { touched(touch, voiceInput, onField: true) }
            }
        }
        .padding(.leading, leadingInset(rows: usesRows))
        .padding(.trailing, trailingInset(rows: usesRows))
        .padding(.bottom, usesRows ? 44 : 0)
    }

    @ViewBuilder private var waveform: some View {
        if voice.state == .listening {
            VoiceInputWaveform(meter: voice.meter, held: holding ? 1 : 0)
                .opacity(press.target == .cancel ? 0.35 : 1)
                .animation(.easeOut(duration: 0.2), value: press.target)
                .padding(.horizontal, holding ? 18 : 96)
                .padding(.bottom, 7 + (36 - VoiceInputWaveform.height) / 2)
                .allowsHitTesting(false)
        }
    }

    private var controlRow: some View {
        HStack(spacing: 0) {
            Button {
                expanded.toggle()
                if expanded { foldCall() }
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
        tapDictated = false
        voice.stopAndSend(needsWords: needsWords) {
            guard !(attachments?.isPreparing ?? false),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasMedia || hasComments
            else { return }
            voice.edited(service: voiceInput, chat: voiceKey)
            call?.edited(in: conversationKey)
            sentAt = .now
            onSend()
        }
    }

    /// The header's phone was tapped. Voice input and the conversation would
    /// share the microphone, so listening ends first, and the conversation
    /// starts once its last words are in the field, which keeps them.
    private func requestConversation() {
        // During a hold, the finger decides what happens to the words.
        guard onScreen, !voice.holding else { return }
        if voice.active {
            tapDictated = false
            voice.stopAndSend { startConversation() }
        } else {
            startConversation()
        }
    }

    private func startConversation() {
        guard let voiceInput, let call else { return }
        focused = false
        hint = nil
        // Listening's old notice would hide what the conversation says.
        voice.edited(service: voiceInput, chat: voiceKey)
        if let voiceKey {
            call.start(service: voiceInput, chat: voiceKey, words: voiceWords)
        } else if let newChat {
            call.start(service: voiceInput, draft: newChat.draft, makeChat: newChat.make)
        }
    }

    /// Voice input, and Send's place: Send, the turn's stop, or the suggestion's button.
    @ViewBuilder private var controls: some View {
        if let voiceInput, showsVoiceInput {
            VoiceInputButton(state: voice.state, held: holding) { touch in
                touched(touch, voiceInput)
            } onActivate: {
                if voice.state == .idle { listen(voiceInput) } else { stopByTap() }
            }
        }
        slot
            .opacity(holding ? 0 : 1)
    }

    /// Starts listening, unless the tap is the second one of a double tap.
    private func listen(_ voiceInput: VoiceInputService, timing: VoiceInputTiming = VoiceInputTiming()) {
        // The spoken words would take the place of a draft or a share that
        // comes in while they are heard.
        guard attachments?.draftSettled ?? true else { return }
        let start = {
            // A conversation's old notice would hide what listening says.
            call?.edited(in: conversationKey)
            hint = nil
            slotRoomListening = slotRoom
            voice.start(service: voiceInput, chat: voiceKey, field: voiceField, text: $text, handle: textHandle, timing: timing)
        }
        // An empty Send's place folds away as Stop ends a task chat's turn,
        // which can bring voice input under the second tap of a double tap.
        if slotRoom { start() } else { tapSlot(.listen, start) }
    }

    private func stopByTap() {
        tapDictated = true
        // Send may take the microphone's place under the second tap of a double tap.
        if slotRoom { voice.stop() } else { tapSlot(.listen) { voice.stop() } }
    }

    /// A touch on the microphone, or one that has stayed on the empty field.
    private func touched(_ touch: VoiceInputTouch, _ voiceInput: VoiceInputService, onField: Bool = false) {
        switch touch {
        case .at(let finger):
            if press.isUp { pressed(finger, voiceInput, onField: onField) }
            press.move(to: finger.travel)
        case .lifted(let finger):
            press.move(to: finger.travel)
            guard let release = press.end(at: finger.time) else { return }
            released(release, voiceInput)
        case .cancelled:
            // The words so far stay in the field, unsent.
            if press.end() != nil, !pressStops { voice.stop() }
        }
    }

    /// On the microphone, listening starts as the finger goes down, so a hold
    /// keeps its first words; what the touch was shows once it ends. On the
    /// field it starts with the hold: until then the touch may be a tap for
    /// the keyboard.
    private func pressed(_ finger: VoiceInputTouch.Finger, _ voiceInput: VoiceInputService, onField: Bool) {
        let window = Self.window
        let arc = HoldArc(field: place.field, window: window?.bounds.size ?? place.field.size,
                          safeBottom: window?.safeAreaInsets.bottom ?? 0, finger: finger.start)
        pressStops = !onField && voice.active
        guard !pressStops else { return press.begin(at: finger.time, arc: arc) }
        if !onField { haptic.prepare() }
        // The system's question takes the touch, so a first tap asks as it
        // lifts, and a first hold asks instead of listening.
        let asks = VoiceAudioSources.asksFirst
        if !asks, !onField {
            keepsKeyboard = focused
            listen(voiceInput, timing: VoiceInputTiming(touch: .microphone, downAt: finger.downAt))
            // A dropped second tap, a draft not back yet, or no socket to listen on.
            guard voice.active else {
                press.begin()
                return press.drop()
            }
        }
        press.begin(at: finger.time, arc: arc, stayed: onField) {
            if asks {
                Task { await askForMicrophone(voiceInput) }
            } else if onField {
                keepsKeyboard = false
                listen(voiceInput, timing: VoiceInputTiming(touch: .field, downAt: finger.downAt))
            }
            guard voice.state == .listening else { return false }
            voice.holding = true
            return true
        }
    }

    private func released(_ release: HoldPress.Release, _ voiceInput: VoiceInputService) {
        switch release {
        case .tap:
            keepsKeyboard = false
            voice.holding = false
            if pressStops { stopByTap() } else if !voice.active { listen(voiceInput) }
        case .hold(let target):
            if voice.holding { HoldHint().learned() }
            switch target {
            case .send:
                // The words wait in the field for the attachment they belong with.
                if attachments?.isPreparing ?? false { voice.stop() } else { stopAndSend(needsWords: true) }
            case .cancel:
                withAnimation(holdAnimation) {
                    voice.discard(service: voiceInput, chat: voiceKey, text: $text, handle: textHandle)
                }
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
        if await AVAudioApplication.requestRecordPermission() {
            hint = "The microphone is allowed. Hold again to talk."
        } else {
            listen(voiceInput)
        }
    }

    /// What Send's place holds now: see `slotControl`.
    private var slotHolds: SlotControl? {
        Self.slotControl(hasDraft: hasDraft, turnRuns: stopVisible, listening: voice.active, inConversation: callHere, suggests: offered != nil)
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
        case .suggestion:
            Button {
                tapSlot(.suggestion) { if let offered { text = offered } }
            } label: {
                Image(systemName: "arrow.right")
                    .romeFont(16, .medium)
                    .foregroundStyle(Palette.sub)
                    .frame(width: 36, height: 36)
                    .contentShape(Circle())
            }
            .accessibilityLabel("Use suggestion")
            .accessibilityHint(Text(verbatim: offered ?? ""))
            .accessibilityIdentifier("composer-suggestion")
            .buttonStyle(PressScaleStyle(scale: 0.9))
            .transition(.scale.combined(with: .opacity))
        case nil:
            // Listening, or a send waiting for its Stop, keeps the room: see `slotTakesRoom`.
            Color.clear
                .frame(width: 36, height: 36)
                .accessibilityHidden(true)
        case .listen:
            // Voice input's own taps: never held here.
            EmptyView()
        }
    }

    /// What Send's place holds: Send once there is something to send, during
    /// a voice conversation too; otherwise Stop while a turn runs. While
    /// listening, the field's stop is the voice control's, and an empty field
    /// holds nothing here. An empty field's suggestion has its button here, so
    /// a tap that fills the field moves no other control.
    static func slotControl(hasDraft: Bool, turnRuns: Bool, listening: Bool, inConversation: Bool = false, suggests: Bool = false) -> SlotControl? {
        if hasDraft { return .send }
        // A voice conversation stops Rome itself, by talking over it.
        if inConversation || listening { return nil }
        if turnRuns { return .stop }
        return suggests ? .suggestion : nil
    }

    /// Whether Send's place takes room. Only what it holds does: an empty
    /// place folds away, so voice input sits at the edge and moves aside as
    /// Send shows, as on the web. Listening keeps the room the place had when
    /// it began (`roomAtStart`), so voice input stays under the finger that
    /// stops it: words heard bring no Send into an empty place, and where Stop
    /// stood, an empty place of the same size stays.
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
                if tapDictated, !UIAccessibility.isVoiceOverRunning, HoldHint().take() {
                    hint = "Next time, hold the microphone while you talk and release to send."
                }
                tapDictated = false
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
    /// would stop the turn a send started.
    private func tapSlot(_ control: SlotControl, _ act: () -> Void) {
        let now = Date()
        guard !Self.dropsSlotTap(control, at: now, after: lastSlotTap) else { return }
        lastSlotTap = SlotTap(control: control, at: now)
        act()
    }

    /// What Send's place holds, and `listen` for voice input once the place
    /// has folded away beside it: see `slotTakesRoom`.
    enum SlotControl { case send, stop, suggestion, listen }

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
            Section {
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
                    Label("Choose files", systemImage: "doc")
                }
            }
            // Apart: they are the chat's, not added to the message.
            if let folders {
                Section {
                    let summary = WorkingFolderCopy.summary(folders.folders)
                    Button(action: onFolders) {
                        Text("Working folders")
                        if let summary { Text(verbatim: summary) }
                        Image(systemName: "folder")
                    }
                    // iOS 26 reads the title alone.
                    .accessibilityLabel(Text("Working folders") + Text(verbatim: summary.map { ", \($0)" } ?? ""))
                }
            }
        } label: {
            Image(systemName: "plus")
                .romeFont(17, .medium)
                .foregroundStyle(Palette.sub)
                .frame(width: 36, height: 36)
                .contentShape(Circle())
        }
        // The folders stay last where the menu opens upward too.
        .menuOrder(.fixed)
        // The camera would cover the voice controls while they listen.
        .disabled(voice.active)
        .accessibilityLabel(folders == nil ? Text("Add photos or files") : Text("Add photos or files, working folders"))
        .accessibilityIdentifier("composer-plus")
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

/// Where the composer is on the screen, a hold's room under it included. Not
/// observed: it moves with each frame of the keyboard, and only an opening list
/// and a starting hold read it.
@MainActor
private final class ComposerPlace {
    var field: CGRect = .zero
}
