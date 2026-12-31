import SwiftUI
import UIKit

final class ChatComposer: UIStackView, UITextViewDelegate {
    private let target = UILabel()
    private let quote = UILabel()
    private let cancelReply = UIButton(type: .system)
    private let editor = UITextView()
    private let placeholder = UILabel()
    private let submit = UIButton(type: .system)
    private lazy var replyBar = UIStackView(arrangedSubviews: [quote, cancelReply])
    private lazy var editorHeight = editor.heightAnchor.constraint(equalToConstant: 44)
    private var composing = false
    private var locked = false
    var onEdit: ((String, Bool) -> Void)?
    var onAction: ((ChatAction) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        axis = .vertical
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 8, leading: 16, bottom: 8, trailing: 8)
        layer.cornerCurve = .continuous
        target.font = .preferredFont(forTextStyle: .caption1)
        quote.font = .preferredFont(forTextStyle: .footnote)
        for label in [target, quote, placeholder] {
            label.adjustsFontForContentSizeCategory = true
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        cancelReply.setImage(UIImage(systemName: "xmark.circle"), for: .normal)
        cancelReply.addTarget(self, action: #selector(clearReply), for: .touchUpInside)
        replyBar.alignment = .center
        addArrangedSubview(target)
        addArrangedSubview(replyBar)

        editor.delegate = self
        editor.backgroundColor = .clear
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.textContainerInset = .init(top: 10, left: 0, bottom: 10, right: 0)
        editor.textContainer.lineFragmentPadding = 0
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
        submit.addTarget(self, action: #selector(send), for: .touchUpInside)
        submit.accessibilityIdentifier = "chat.submit"
        for button in [cancelReply, submit] {
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
            button.heightAnchor.constraint(equalToConstant: 44).isActive = true
        }
        let input = UIStackView(arrangedSubviews: [editor, submit])
        input.alignment = .bottom
        input.spacing = 8
        addArrangedSubview(input)
    }

    required init(coder: NSCoder) { fatalError("Programmatic view") }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard editor.bounds.width > 0 else { return }
        let size = editor.sizeThatFits(.init(width: editor.bounds.width, height: .greatestFiniteMagnitude))
        let limit = min(144, (window?.bounds.height ?? 600) * 0.24)
        let height = max(44, min(limit, ceil(size.height)))
        if editorHeight.constant != height { editorHeight.constant = height }
    }

    func render(_ page: ChatPage) {
        let style = ChatStyle(page.frame)
        let t = style.t
        backgroundColor = UIColor(style.paper)
        tintColor = UIColor(style.accent)
        layer.cornerRadius = style.garden ? 26 : 16
        target.text = page.frame.target
        target.isHidden = page.frame.target.isEmpty
        target.textColor = UIColor(style.secondary)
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
        locked = page.sending || page.closing
        cancelReply.isEnabled = !locked
        editor.accessibilityLabel = t("输入消息", "Message")
        placeholder.text = t("输入消息…", "Write a message…")
        placeholder.textColor = UIColor(style.secondary)
        if editor.markedTextRange == nil && !composing && editor.text != page.text {
            editor.text = page.text
            setNeedsLayout()
        }
        renderSubmit(page)
    }

    func renderSubmit(_ page: ChatPage) {
        let style = ChatStyle(page.frame)
        let t = style.t
        let retry = page.retrying
        placeholder.isHidden = !editor.text.isEmpty
        var config = UIButton.Configuration.filled()
        config.cornerStyle = .capsule
        config.baseBackgroundColor = UIColor(style.accent)
        config.baseForegroundColor = style.dark ? .black : .white
        config.image = UIImage(systemName: retry ? "arrow.clockwise" : "arrow.up")
        config.showsActivityIndicator = page.sending
        submit.configuration = config
        submit.isEnabled = page.canSubmit && editor.markedTextRange == nil && !composing
        submit.accessibilityLabel = page.sending ? t("正在发送", "Sending") :
            (retry ? t("重试发送", "Retry send") : t("发送", "Send"))
    }

    func focus() { editor.becomeFirstResponder() }

    func commit() {
        if editor.markedTextRange != nil { editor.unmarkText() }
        textViewDidChange(editor)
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

    @objc func send() {
        guard !locked, editor.markedTextRange == nil, !composing else { return }
        commit()
        onAction?(.send)
    }
}
