import SwiftUI
import UIKit

final class ChatComposer: UIStackView, UITextViewDelegate, UIGestureRecognizerDelegate {
    private let addWrap = UIView()
    private let addSurface = PetalSurface()
    private let add = UIButton(type: .system)

    private let fieldWrap = UIView()
    private let fieldSurface = PetalSurface()
    private let replyAccent = UIView()
    private let quote = UILabel()
    private let cancelReply = UIButton(type: .system)
    private lazy var replyBar = UIStackView(arrangedSubviews: [replyAccent, quote, cancelReply])
    private let voiceDraft = UIButton(type: .system)

    private let editor = UITextView()
    private let placeholder = UILabel()
    private let hold = UIButton(type: .system)
    private let target = UIButton(type: .system)
    private let targetPill = UIView()
    private let targetIcon = UIImageView()
    private let targetLabel = UILabel()
    private let targetChevron = UIImageView()
    private let voice = UIButton(type: .system)
    private let submitWrap = UIView()
    private let dewView = DewLayerView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let submit = UIButton(type: .system)
    private lazy var inputRow = UIStackView(arrangedSubviews: [entry, target, voice, submitWrap])
    private let entry = UIView()

    private var voiceMode = false
    private var canDictate = false
    private var holdOrigin = CGPoint.zero
    private var heldID: String?
    private var selection: NSRange?
    private var editResult: (original: String, suffix: Int)?
    private var speechStyle: ChatStyle?
    private var currentAmbient = Ambient(.morning)
    private lazy var editorHeight = editor.heightAnchor.constraint(equalToConstant: 44)
    private var composing = false
    private var locked = false
    private var showsCall = false
    private var lastPage: ChatPage?

    var availableHeight: CGFloat? {
        didSet { if oldValue != availableHeight { setNeedsLayout() } }
    }
    var onEdit: ((String, Bool) -> Void)?
    var onAction: ((ChatAction) -> Void)?
    var onCompose: ((ComposeTool) -> Void)?
    var onDictate: ((NSRange) -> String?)?
    var onSlide: ((String, CGSize?, Bool) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        axis = .horizontal
        alignment = .bottom
        spacing = 8
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 0, leading: 2, bottom: 0, trailing: 2)
        backgroundColor = .clear

        // Leading 52 pt petal "+" circle outside the field.
        addSurface.radius = 26
        add.setImage(UIImage(systemName: "plus", withConfiguration: UIImage.SymbolConfiguration(pointSize: 19, weight: .medium)), for: .normal)
        add.accessibilityIdentifier = "chat.add"
        add.addTarget(self, action: #selector(addToConversation), for: .touchUpInside)
        for view in [addSurface, add] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addWrap.addSubview(view)
            NSLayoutConstraint.activate([
                view.topAnchor.constraint(equalTo: addWrap.topAnchor),
                view.bottomAnchor.constraint(equalTo: addWrap.bottomAnchor),
                view.leadingAnchor.constraint(equalTo: addWrap.leadingAnchor),
                view.trailingAnchor.constraint(equalTo: addWrap.trailingAnchor)
            ])
        }
        NSLayoutConstraint.activate([
            addWrap.widthAnchor.constraint(equalToConstant: 52),
            addWrap.heightAnchor.constraint(equalToConstant: 52)
        ])
        addArrangedSubview(addWrap)

        // Reply bar inside the top of the field pill.
        replyAccent.layer.cornerRadius = 1
        replyAccent.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            replyAccent.widthAnchor.constraint(equalToConstant: 2),
            replyAccent.heightAnchor.constraint(equalToConstant: 16)
        ])
        quote.font = Air.uiFont(13, .regular, relativeTo: .footnote)
        quote.numberOfLines = 1
        quote.lineBreakMode = .byTruncatingTail
        for label in [quote, placeholder] {
            label.adjustsFontForContentSizeCategory = true
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        cancelReply.setImage(UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .medium)), for: .normal)
        cancelReply.addTarget(self, action: #selector(clearReply), for: .touchUpInside)
        replyBar.alignment = .center
        replyBar.spacing = 8
        replyBar.isLayoutMarginsRelativeArrangement = true
        replyBar.directionalLayoutMargins = .init(top: 4, leading: 16, bottom: 0, trailing: 6)

        // Existing draft shortcut shown when hold-to-talk is open with text.
        voiceDraft.isHidden = true
        voiceDraft.contentHorizontalAlignment = .leading
        voiceDraft.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        voiceDraft.accessibilityIdentifier = "chat.voiceDraft"
        voiceDraft.addTarget(self, action: #selector(voiceInput), for: .touchUpInside)
        let draftHeight = voiceDraft.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        draftHeight.priority = .defaultHigh
        draftHeight.isActive = true

        // Text editor and hold-to-talk surface.
        editor.delegate = self
        editor.backgroundColor = .clear
        editor.font = Air.uiFont(15.5, .regular, relativeTo: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.textContainerInset = .init(top: 12, left: 0, bottom: 12, right: 0)
        editor.textContainer.lineFragmentPadding = 0
        editor.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        editor.accessibilityIdentifier = "chat.message"
        editorHeight.isActive = true
        placeholder.font = editor.font
        placeholder.numberOfLines = 1
        placeholder.lineBreakMode = .byTruncatingTail
        placeholder.isAccessibilityElement = false
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        editor.addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: editor.frameLayoutGuide.leadingAnchor),
            placeholder.trailingAnchor.constraint(equalTo: editor.frameLayoutGuide.trailingAnchor),
            placeholder.centerYAnchor.constraint(equalTo: editor.frameLayoutGuide.centerYAnchor)
        ])

        hold.accessibilityIdentifier = "chat.hold"
        hold.titleLabel?.font = Air.uiFont(15, .medium, relativeTo: .callout)
        hold.titleLabel?.adjustsFontForContentSizeCategory = true
        hold.titleLabel?.adjustsFontSizeToFitWidth = true
        hold.addTarget(self, action: #selector(activateHold(_:event:)), for: .primaryActionTriggered)
        hold.isHidden = true
        entry.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for surface in [editor, hold] as [UIView] {
            entry.addSubview(surface)
            surface.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                surface.topAnchor.constraint(equalTo: entry.topAnchor),
                surface.bottomAnchor.constraint(equalTo: entry.bottomAnchor),
                surface.leadingAnchor.constraint(equalTo: entry.leadingAnchor),
                surface.trailingAnchor.constraint(equalTo: entry.trailingAnchor)
            ])
            let gesture = UILongPressGestureRecognizer(target: self, action: #selector(holdChanged(_:)))
            gesture.minimumPressDuration = 0.28
            gesture.allowableMovement = 14
            gesture.delegate = self
            surface.addGestureRecognizer(gesture)
        }

        // Inline cloud destination chip ("本机 ⌄" / "Run on") inside a 44 pt touch target.
        configureDestinationChip()

        // Trailing voice toggle (mic / keyboard).
        voice.setImage(UIImage(systemName: "mic", withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium)), for: .normal)
        voice.accessibilityIdentifier = "chat.voice"
        voice.addTarget(self, action: #selector(voiceInput), for: .touchUpInside)

        // Trailing submit / dew / spinner / call waveform wrapper.
        dewView.translatesAutoresizingMaskIntoConstraints = false
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.hidesWhenStopped = true
        spinner.isUserInteractionEnabled = false
        submit.translatesAutoresizingMaskIntoConstraints = false
        submit.addTarget(self, action: #selector(tappedSubmit), for: .touchUpInside)
        submitWrap.addSubview(dewView)
        submitWrap.addSubview(spinner)
        submitWrap.addSubview(submit)
        NSLayoutConstraint.activate([
            dewView.centerXAnchor.constraint(equalTo: submitWrap.centerXAnchor),
            dewView.centerYAnchor.constraint(equalTo: submitWrap.centerYAnchor),
            dewView.widthAnchor.constraint(equalToConstant: 40),
            dewView.heightAnchor.constraint(equalToConstant: 40),
            spinner.centerXAnchor.constraint(equalTo: submitWrap.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: submitWrap.centerYAnchor),
            submit.topAnchor.constraint(equalTo: submitWrap.topAnchor),
            submit.bottomAnchor.constraint(equalTo: submitWrap.bottomAnchor),
            submit.leadingAnchor.constraint(equalTo: submitWrap.leadingAnchor),
            submit.trailingAnchor.constraint(equalTo: submitWrap.trailingAnchor)
        ])

        for control in [cancelReply, voice, submitWrap] as [UIView] {
            let width = control.widthAnchor.constraint(equalToConstant: 44)
            width.priority = UILayoutPriority(999)
            width.isActive = true
            control.heightAnchor.constraint(equalToConstant: 44).isActive = true
        }

        inputRow.alignment = .bottom
        inputRow.spacing = 2
        inputRow.isLayoutMarginsRelativeArrangement = true
        inputRow.directionalLayoutMargins = .init(top: 4, leading: 18, bottom: 4, trailing: 6)

        fieldSurface.radius = 26
        let fieldStack = UIStackView(arrangedSubviews: [replyBar, voiceDraft, inputRow])
        fieldStack.axis = .vertical
        fieldStack.spacing = 0
        for view in [fieldSurface, fieldStack] {
            view.translatesAutoresizingMaskIntoConstraints = false
            fieldWrap.addSubview(view)
            NSLayoutConstraint.activate([
                view.topAnchor.constraint(equalTo: fieldWrap.topAnchor),
                view.bottomAnchor.constraint(equalTo: fieldWrap.bottomAnchor),
                view.leadingAnchor.constraint(equalTo: fieldWrap.leadingAnchor),
                view.trailingAnchor.constraint(equalTo: fieldWrap.trailingAnchor)
            ])
        }
        fieldWrap.heightAnchor.constraint(greaterThanOrEqualToConstant: 52).isActive = true
        addArrangedSubview(fieldWrap)
    }

    required init(coder: NSCoder) { fatalError("Programmatic view") }

    private func configureDestinationChip() {
        var config = UIButton.Configuration.plain()
        config.contentInsets = .zero
        target.configuration = config
        target.accessibilityIdentifier = "chat.destination"
        target.addTarget(self, action: #selector(chooseDestination), for: .touchUpInside)
        target.setContentHuggingPriority(.required, for: .horizontal)
        target.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        target.configurationUpdateHandler = { [weak self] button in
            self?.targetPill.alpha = button.isEnabled ? (button.isHighlighted ? 0.65 : 1) : 0.45
        }

        targetPill.isUserInteractionEnabled = false
        targetPill.layer.cornerRadius = 14
        targetPill.layer.cornerCurve = .continuous
        targetPill.translatesAutoresizingMaskIntoConstraints = false

        targetIcon.image = UIImage(systemName: "desktopcomputer",
                                   withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .medium))
        targetIcon.contentMode = .scaleAspectFit
        targetIcon.setContentHuggingPriority(.required, for: .horizontal)
        targetIcon.setContentCompressionResistancePriority(.required, for: .horizontal)

        targetLabel.font = Air.uiFont(12, .medium, relativeTo: .caption1)
        targetLabel.adjustsFontForContentSizeCategory = true
        targetLabel.numberOfLines = 1
        targetLabel.lineBreakMode = .byTruncatingTail
        targetLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        targetChevron.image = UIImage(systemName: "chevron.down",
                                      withConfiguration: UIImage.SymbolConfiguration(pointSize: 9, weight: .semibold))
        targetChevron.contentMode = .scaleAspectFit
        targetChevron.setContentHuggingPriority(.required, for: .horizontal)
        targetChevron.setContentCompressionResistancePriority(.required, for: .horizontal)

        let chipRow = UIStackView(arrangedSubviews: [targetIcon, targetLabel, targetChevron])
        chipRow.axis = .horizontal
        chipRow.alignment = .center
        chipRow.spacing = 4
        chipRow.isUserInteractionEnabled = false
        chipRow.translatesAutoresizingMaskIntoConstraints = false
        targetPill.addSubview(chipRow)
        target.addSubview(targetPill)

        let minWidth = target.widthAnchor.constraint(greaterThanOrEqualToConstant: 44)
        minWidth.priority = .defaultHigh
        let maxWidth = target.widthAnchor.constraint(lessThanOrEqualToConstant: 112)
        maxWidth.priority = .defaultHigh
        let minHeight = target.heightAnchor.constraint(equalToConstant: 44)
        minHeight.priority = .defaultHigh
        NSLayoutConstraint.activate([
            minHeight,
            minWidth,
            maxWidth,
            targetPill.heightAnchor.constraint(equalToConstant: 28),
            targetPill.centerYAnchor.constraint(equalTo: target.centerYAnchor),
            targetPill.leadingAnchor.constraint(equalTo: target.leadingAnchor, constant: 2),
            targetPill.trailingAnchor.constraint(equalTo: target.trailingAnchor, constant: -2),
            chipRow.leadingAnchor.constraint(equalTo: targetPill.leadingAnchor, constant: 8),
            chipRow.trailingAnchor.constraint(equalTo: targetPill.trailingAnchor, constant: -7),
            chipRow.centerYAnchor.constraint(equalTo: targetPill.centerYAnchor)
        ])
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard editor.bounds.width > 0 else { return }
        let size = editor.sizeThatFits(.init(width: editor.bounds.width, height: .greatestFiniteMagnitude))
        var limit = min(144, (window?.bounds.height ?? 600) * 0.24)
        if let availableHeight {
            let controls = bounds.height - editor.bounds.height
            limit = min(limit, max(44, availableHeight - controls))
        }
        let height = voiceMode ? 44 : max(44, min(limit, ceil(size.height)))
        if editorHeight.constant != height { editorHeight.constant = height }
    }

    func render(_ page: ChatPage) {
        lastPage = page
        let style = ChatStyle(page.frame)
        let ambient = style.ambient
        let t = style.t
        currentAmbient = ambient
        tintColor = UIColor(style.accent)
        addSurface.apply(ambient, strong: false, level: 1)
        add.tintColor = UIColor(ambient.ink)
        replyAccent.backgroundColor = UIColor(ambient.accent.opacity(0.6))
        cancelReply.tintColor = UIColor(ambient.ink3)
        targetPill.backgroundColor = UIColor(ambient.cloud)
        targetIcon.tintColor = UIColor(ambient.ink2)
        targetLabel.textColor = UIColor(ambient.ink2)
        targetChevron.tintColor = UIColor(ambient.ink3)
        voice.tintColor = UIColor(ambient.ink2)
        voiceDraft.tintColor = UIColor(ambient.ink2)
        spinner.color = UIColor(ambient.accentBright)
        if speechStyle != style {
            editor.textColor = UIColor(style.ink)
            quote.textColor = UIColor(ambient.ink2)
            hold.tintColor = UIColor(ambient.accent)
        }

        targetLabel.text = page.frame.target.isEmpty ? t("执行位置", "Run on") : page.frame.target
        target.accessibilityLabel = t("执行位置", "Run on")
        target.accessibilityValue = page.frame.target
        target.isHidden = !page.frame.personal
        target.isEnabled = page.canCompose(.destination)
        target.setNeedsUpdateConfiguration()

        add.accessibilityLabel = t("添加到对话", "Add to conversation")
        add.isEnabled = page.canCompose(.add)
        addWrap.alpha = add.isEnabled ? 1 : 0.45

        speechStyle = style
        canDictate = page.canDictate
        if !page.frame.personal { voiceMode = false }
        voice.isEnabled = canDictate || (voiceMode && !page.voice.busy)
        hold.isEnabled = canDictate || page.voice.capture != nil
        hold.setTitle(page.voice.capture == nil ? t("按住说话", "Hold to talk") : t("正在听", "Listening"), for: .normal)
        hold.accessibilityLabel = t("按住说话", "Hold to talk")
        hold.accessibilityHint = t("双击开始听写，可转为文字或取消", "Double-tap to dictate, then edit or cancel")

        replyBar.isHidden = page.frame.draft.replyTo == nil
        if let id = page.frame.draft.replyTo {
            if let row = page.rows[id] {
                quote.text = t("回复 ", "Reply to ") + row.name + " · " + ChatMarkdown.excerpt(row.text)
            } else {
                quote.text = t("原消息不可用，请取消引用", "Original unavailable. Remove this reply.")
            }
        } else {
            quote.text = nil
        }
        cancelReply.accessibilityLabel = t("取消引用", "Cancel reply")
        locked = page.sending || page.closing || page.voice.busy
        cancelReply.isEnabled = !locked
        editor.accessibilityLabel = t("输入消息", "Message")
        placeholder.text = page.frame.personal
            ? t("和 " + page.frame.title + " 聊聊…", "Chat with " + page.frame.title + "…")
            : t("输入消息…", "Write a message…")
        placeholder.textColor = UIColor(ambient.ink3)
        if editor.markedTextRange == nil && !composing && editor.text != page.text {
            editor.text = page.text
            selection = nil
            setNeedsLayout()
        }
        if heldID != page.voice.capture?.id { heldID = nil }
        if !page.voice.busy, let result = editResult {
            editResult = nil
            if result.original != page.text && window?.isKeyWindow == true {
                let offset = max(0, page.text.utf16.count - result.suffix)
                selection = NSRange(location: offset, length: 0)
                focus()
            }
        }
        renderVoiceMode()
        renderSubmit(page)
    }

    func renderSubmit(_ page: ChatPage) {
        lastPage = page
        let style = ChatStyle(page.frame)
        let ambient = style.ambient
        let t = style.t
        let empty = editor.text.isEmpty
        let retry = page.retrying
        let confirmed = editor.markedTextRange == nil && !composing
        showsCall = confirmed && empty && page.canCompose(.call)
        placeholder.isHidden = !empty

        let showVoice = page.frame.personal && (voiceMode || (empty && !page.sending && !retry))
        voice.isHidden = !showVoice

        let showSubmit = showsCall || page.sending || retry || !page.frame.personal || !empty
        submitWrap.isHidden = !showSubmit

        let enabled = showsCall || (page.canSubmit && confirmed)
        submit.isEnabled = enabled
        submit.accessibilityIdentifier = showsCall ? "chat.call" : "chat.submit"

        if page.sending {
            dewView.isHidden = true
            submit.setImage(nil, for: .normal)
            spinner.startAnimating()
            submit.accessibilityLabel = t("正在发送", "Sending")
        } else if showsCall {
            spinner.stopAnimating()
            dewView.isHidden = true
            let icon = UIImage(systemName: "waveform",
                               withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium))
            submit.setImage(icon, for: .normal)
            submit.tintColor = UIColor(ambient.ink2)
            submit.accessibilityLabel = t("实时对话", "Voice conversation")
        } else {
            spinner.stopAnimating()
            dewView.isHidden = false
            dewView.apply(ambient, enabled: enabled)
            let symbol = retry ? "arrow.clockwise" : "arrow.up"
            let icon = UIImage(systemName: symbol,
                               withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .semibold))
            submit.setImage(icon, for: .normal)
            submit.tintColor = enabled ? .white : UIColor(ambient.ink3)
            submit.accessibilityLabel = retry ? t("重试发送", "Retry send") : t("发送", "Send")
        }
    }

    func focus() {
        voiceMode = false
        renderVoiceMode()
        if let lastPage { renderSubmit(lastPage) }
        editor.becomeFirstResponder()
        if let selection, NSMaxRange(selection) <= editor.text.utf16.count { editor.selectedRange = selection }
        selection = nil
    }

    func commit() -> Bool {
        if editor.markedTextRange != nil { editor.unmarkText() }
        textViewDidChange(editor)
        return !composing
    }

    func textViewDidBeginEditing(_ textView: UITextView) {
        if !voiceMode { fieldSurface.setFocused(true, ambient: currentAmbient) }
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        fieldSurface.setFocused(false, ambient: currentAmbient)
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
        !locked
    }

    func textViewDidChange(_ textView: UITextView) {
        composing = textView.markedTextRange != nil
        placeholder.isHidden = !textView.text.isEmpty
        setNeedsLayout()
        onEdit?(textView.text, composing)
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if composing && textView.markedTextRange == nil { textViewDidChange(textView) }
    }

    @objc private func clearReply() {
        onAction?(.clearReply)
    }

    @objc private func chooseDestination() { onCompose?(.destination) }
    @objc private func addToConversation() { onCompose?(.add) }
    @objc private func voiceInput() {
        if voiceMode { return focus() }
        guard canDictate, commit() else { return }
        selection = dictationRange
        voiceMode = true
        editor.resignFirstResponder()
        renderVoiceMode()
        if let lastPage { renderSubmit(lastPage) }
    }

    private func renderVoiceMode() {
        guard let style = speechStyle else { return }
        let ambient = style.ambient
        editor.isHidden = voiceMode
        hold.isHidden = !voiceMode
        voiceDraft.isHidden = !voiceMode || editor.text.isEmpty
        voiceDraft.isEnabled = !locked
        var draftConfig = UIButton.Configuration.plain()
        draftConfig.contentInsets = .init(top: 8, leading: 16, bottom: 4, trailing: 16)
        draftConfig.title = voiceMode ? editor.text : nil
        draftConfig.titleLineBreakMode = .byTruncatingTail
        draftConfig.baseForegroundColor = UIColor(ambient.ink2)
        draftConfig.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { source in
            var attributes = source
            attributes.font = Air.uiFont(14, .regular, relativeTo: .subheadline)
            return attributes
        }
        voiceDraft.configuration = draftConfig
        voiceDraft.accessibilityLabel = style.t("编辑草稿", "Edit draft")
        voiceDraft.accessibilityValue = voiceMode ? editor.text : nil
        inputRow.directionalLayoutMargins.leading = voiceMode ? 6 : 18
        if voiceMode {
            fieldSurface.applyWell(ambient)
            fieldSurface.setFocused(false, ambient: ambient)
        } else {
            fieldSurface.apply(ambient, strong: true, level: 2)
            fieldSurface.setFocused(editor.isFirstResponder, ambient: ambient)
        }
        let icon = UIImage(systemName: voiceMode ? "keyboard" : "mic",
                           withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium))
        voice.setImage(icon, for: .normal)
        voice.accessibilityLabel = voiceMode ? style.t("切换键盘输入", "Switch to keyboard") :
            style.t("切换语音输入", "Switch to voice input")
        setNeedsLayout()
    }

    private var dictationRange: NSRange {
        let range = selection ?? editor.selectedRange
        return range.location == NSNotFound ? NSRange(location: editor.text.utf16.count, length: 0) : range
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard canDictate, !locked, !composing, editor.markedTextRange == nil,
              gestureRecognizer.view === hold || editor.text.isEmpty else { return false }
        holdOrigin = touch.location(in: window)
        return true
    }

    @objc private func activateHold(_ sender: UIButton, event: UIEvent?) {
        guard event?.type != .touches, canDictate, !locked else { return }
        _ = onDictate?(dictationRange)
    }

    @objc private func holdChanged(_ gesture: UILongPressGestureRecognizer) {
        let point = gesture.location(in: window)
        let shift = CGSize(width: point.x - holdOrigin.x, height: point.y - holdOrigin.y)
        switch gesture.state {
        case .began:
            guard canDictate, !locked, editor.markedTextRange == nil, !composing,
                  gesture.view === hold || editor.text.isEmpty else { return }
            heldID = onDictate?(dictationRange)
        case .changed, .ended:
            guard let heldID else { return }
            if gesture.state == .ended { self.heldID = nil }
            onSlide?(heldID, shift, gesture.state == .ended)
        case .cancelled, .failed:
            if let heldID { onSlide?(heldID, nil, true) }
            heldID = nil
        default: break
        }
    }

    func finishingDictation(_ choice: DictationEnd) {
        heldID = nil
        editResult = nil
        if choice == .edit {
            editResult = (editor.text, max(0, editor.text.utf16.count - NSMaxRange(dictationRange)))
        }
    }

    @objc private func tappedSubmit() {
        guard !locked, editor.markedTextRange == nil, !composing else { return }
        if showsCall {
            onCompose?(.call)
        } else {
            send()
        }
    }

    func send() {
        guard !locked, editor.markedTextRange == nil, !composing, commit() else { return }
        onAction?(.send)
    }
}
