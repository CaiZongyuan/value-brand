import SwiftUI
import UIKit

final class ChatComposer: UIStackView, UITextViewDelegate, UIGestureRecognizerDelegate {
    private let target = UIButton(type: .system)
    private let add = UIButton(type: .system)
    private let voice = UIButton(type: .system)
    private let quote = UILabel()
    private let cancelReply = UIButton(type: .system)
    private let editor = UITextView()
    private let hold = UIButton(type: .system)
    private let voiceDraft = UIButton(type: .system)
    private var voiceMode = false
    private var canDictate = false
    private var holdOrigin = CGPoint.zero
    private var heldID: String?
    private var selection: NSRange?
    private var editResult: (original: String, suffix: Int)?
    private var speechStyle: ChatStyle?
    private let placeholder = UILabel()
    private let submit = UIButton(type: .system)
    private lazy var replyBar = UIStackView(arrangedSubviews: [quote, cancelReply])
    private lazy var editorHeight = editor.heightAnchor.constraint(equalToConstant: 44)
    private var composing = false
    private var locked = false
    private var showsCall = false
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
        axis = .vertical
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 8, leading: 8, bottom: 8, trailing: 8)
        layer.cornerCurve = .continuous
        target.contentHorizontalAlignment = .leading
        target.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        target.accessibilityIdentifier = "chat.destination"
        target.addTarget(self, action: #selector(chooseDestination), for: .touchUpInside)
        let targetHeight = target.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        targetHeight.priority = .defaultHigh
        targetHeight.isActive = true
        quote.font = .preferredFont(forTextStyle: .footnote)
        for label in [quote, placeholder] {
            label.adjustsFontForContentSizeCategory = true
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        cancelReply.setImage(UIImage(systemName: "xmark.circle"), for: .normal)
        cancelReply.addTarget(self, action: #selector(clearReply), for: .touchUpInside)
        replyBar.alignment = .center
        addArrangedSubview(target)
        addArrangedSubview(replyBar)
        voiceDraft.isHidden = true
        voiceDraft.contentHorizontalAlignment = .leading
        voiceDraft.titleLabel?.lineBreakMode = .byTruncatingTail
        voiceDraft.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        voiceDraft.accessibilityIdentifier = "chat.voiceDraft"
        voiceDraft.addTarget(self, action: #selector(voiceInput), for: .touchUpInside)
        let draftHeight = voiceDraft.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        draftHeight.priority = .defaultHigh
        draftHeight.isActive = true
        addArrangedSubview(voiceDraft)

        editor.delegate = self
        editor.backgroundColor = .clear
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.textContainerInset = .init(top: 10, left: 0, bottom: 10, right: 0)
        editor.textContainer.lineFragmentPadding = 0
        editor.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        editor.accessibilityIdentifier = "chat.message"
        editorHeight.isActive = true
        placeholder.font = editor.font
        placeholder.isAccessibilityElement = false
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        editor.addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: editor.frameLayoutGuide.leadingAnchor),
            placeholder.trailingAnchor.constraint(equalTo: editor.frameLayoutGuide.trailingAnchor),
            placeholder.centerYAnchor.constraint(equalTo: editor.frameLayoutGuide.centerYAnchor)
        ])
        var plus = UIButton.Configuration.tinted()
        plus.image = UIImage(systemName: "plus")
        plus.cornerStyle = .capsule
        add.configuration = plus
        add.accessibilityIdentifier = "chat.add"
        add.addTarget(self, action: #selector(addToConversation), for: .touchUpInside)
        voice.setImage(UIImage(systemName: "mic"), for: .normal)
        voice.accessibilityIdentifier = "chat.voice"
        voice.addTarget(self, action: #selector(voiceInput), for: .touchUpInside)
        submit.addTarget(self, action: #selector(tappedSubmit), for: .touchUpInside)
        for button in [cancelReply, add, voice, submit] {
            let width = button.widthAnchor.constraint(equalToConstant: 44)
            width.priority = UILayoutPriority(999)
            width.isActive = true
            button.heightAnchor.constraint(equalToConstant: 44).isActive = true
        }
        let entry = UIView()
        hold.accessibilityIdentifier = "chat.hold"
        hold.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        hold.titleLabel?.adjustsFontForContentSizeCategory = true
        hold.titleLabel?.adjustsFontSizeToFitWidth = true
        hold.addTarget(self, action: #selector(activateHold(_:event:)), for: .primaryActionTriggered)
        hold.isHidden = true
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
        let input = UIStackView(arrangedSubviews: [add, entry, voice, submit])
        input.alignment = .bottom
        input.spacing = 4
        addArrangedSubview(input)
    }

    required init(coder: NSCoder) { fatalError("Programmatic view") }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard editor.bounds.width > 0 else { return }
        let size = editor.sizeThatFits(.init(width: editor.bounds.width, height: .greatestFiniteMagnitude))
        var limit = min(144, (window?.bounds.height ?? 600) * 0.24)
        if let availableHeight {
            let controls = bounds.height - editor.bounds.height
            limit = min(limit, availableHeight - controls)
        }
        let height = voiceMode ? 44 : max(44, min(limit, ceil(size.height)))
        if editorHeight.constant != height { editorHeight.constant = height }
    }

    func render(_ page: ChatPage) {
        let style = ChatStyle(page.frame)
        let t = style.t
        backgroundColor = UIColor(page.frame.home?.phase.glass ?? style.paper)
        layer.borderWidth = page.frame.home == nil ? 0 : 1
        layer.borderColor = UIColor.white.withAlphaComponent(style.dark ? 0.24 : 0.68).cgColor
        tintColor = UIColor(style.accent)
        if speechStyle != style {
            editor.textColor = UIColor(style.ink)
            quote.textColor = UIColor(style.ink)
        }
        layer.cornerRadius = style.garden ? 26 : 16
        var destination = UIButton.Configuration.plain()
        destination.title = page.frame.target.isEmpty ? t("执行位置", "Run on") : page.frame.target
        destination.titleLineBreakMode = .byTruncatingTail
        destination.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(textStyle: .caption2))
        destination.imagePlacement = .trailing
        destination.imagePadding = 6
        destination.baseForegroundColor = UIColor(style.secondary)
        destination.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { source in
            var attributes = source
            attributes.font = UIFont.preferredFont(forTextStyle: .footnote)
            return attributes
        }
        target.configuration = destination
        target.titleLabel?.numberOfLines = 1
        target.accessibilityLabel = t("执行位置", "Run on")
        target.accessibilityValue = page.frame.target
        target.isHidden = !page.frame.personal
        target.isEnabled = page.canCompose(.destination)
        add.accessibilityLabel = t("添加到对话", "Add to conversation")
        add.isEnabled = page.canCompose(.add)
        speechStyle = style
        canDictate = page.canDictate
        if !page.frame.personal { voiceMode = false }
        voice.isHidden = !page.frame.personal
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
        placeholder.text = canDictate ? t("发消息或按住说话", "Message or hold to talk") : t("输入消息…", "Write a message…")
        placeholder.textColor = UIColor(style.secondary)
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
        let style = ChatStyle(page.frame)
        let t = style.t
        let retry = page.retrying
        let confirmed = editor.markedTextRange == nil && !composing
        showsCall = confirmed && editor.text.isEmpty && page.canCompose(.call)
        placeholder.isHidden = !editor.text.isEmpty
        var config = UIButton.Configuration.filled()
        config.cornerStyle = .capsule
        config.baseBackgroundColor = UIColor(style.accent)
        config.baseForegroundColor = style.dark ? .black : .white
        let icon = showsCall ? "waveform" : (retry ? "arrow.clockwise" : "arrow.up")
        config.image = UIImage(systemName: icon)
        config.showsActivityIndicator = page.sending
        submit.configuration = config
        submit.isEnabled = showsCall || (page.canSubmit && confirmed)
        submit.accessibilityIdentifier = showsCall ? "chat.call" : "chat.submit"
        if showsCall {
            submit.accessibilityLabel = t("实时对话", "Voice conversation")
        } else {
            submit.accessibilityLabel = page.sending ? t("正在发送", "Sending") :
                (retry ? t("重试发送", "Retry send") : t("发送", "Send"))
        }
    }

    func focus() {
        voiceMode = false
        renderVoiceMode()
        editor.becomeFirstResponder()
        if let selection, NSMaxRange(selection) <= editor.text.utf16.count { editor.selectedRange = selection }
        selection = nil
    }

    func commit() -> Bool {
        if editor.markedTextRange != nil { editor.unmarkText() }
        textViewDidChange(editor)
        return !composing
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
    }

    private func renderVoiceMode() {
        guard let style = speechStyle else { return }
        editor.isHidden = voiceMode
        hold.isHidden = !voiceMode
        voiceDraft.isHidden = !voiceMode || editor.text.isEmpty
        voiceDraft.isEnabled = !locked
        voiceDraft.setTitle(voiceMode ? editor.text : nil, for: .normal)
        voiceDraft.accessibilityLabel = style.t("编辑草稿", "Edit draft")
        voiceDraft.accessibilityValue = voiceMode ? editor.text : nil
        voice.setImage(UIImage(systemName: voiceMode ? "keyboard" : "mic"), for: .normal)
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
