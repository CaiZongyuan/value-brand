import SwiftUI
import UIKit

struct ChatChecklist<Original: View>: View {
    let list: NativeChecklist.List
    let style: ChatStyle
    let original: Original
    let perform: (NativeChecklistAction) -> Bool
    let focus: (ChecklistEditor) -> Void
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: list.title).font(.title3.weight(.semibold))
                .foregroundStyle(style.ink)
                .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            summary
            Divider()
            VStack(spacing: 0) {
                ForEach(list.items) { item in
                    itemRow(item)
                }
            }.disabled(list.error != nil)
            ChecklistField(list: list, style: style, perform: perform, focus: focus)
            if list.full {
                let limit = NativeChecklist.itemLimit
                Text(style.t("最多 \(limit) 项", "Limit of \(limit) items")).font(.footnote).foregroundStyle(style.secondary)
            }
            footer
            DisclosureGroup(isExpanded: $expanded) {
                original
            } label: {
                Text(expanded ? style.t("收起原回复", "Hide original reply") : style.t("查看原回复", "View original reply"))
                    .font(.subheadline).foregroundStyle(style.accent).frame(minHeight: 44)
            }
        }
        .padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 4)
        .background(style.paper.opacity(0.94), in: RoundedRectangle(cornerRadius: style.garden ? 22 : 12))
        .overlay(RoundedRectangle(cornerRadius: style.garden ? 22 : 12).stroke(style.checklistEdge))
        .accessibilityElement(children: .contain)
    }

    private var summary: some View {
        let done = list.items.filter(\.checked).count
        let total = list.items.count
        return HStack(spacing: 8) {
            Text("\(done) / \(total)").monospacedDigit().fixedSize()
                .accessibilityLabel(style.t("已完成 \(done) 项，共 \(total) 项", "\(done) of \(total) completed"))
            Spacer(minLength: 0)
            Text(style.t("更改仅保存在本机", "Edits stay on this device"))
                .multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
        }.font(.footnote).foregroundStyle(style.secondary)
    }

    private func itemRow(_ item: NativeChecklist.Item) -> some View {
        HStack(spacing: 4) {
            Button {
                _ = perform(.check(itemId: item.id, checked: !item.checked))
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: item.checked ? "checkmark.circle.fill" : "circle")
                        .font(.title3).foregroundStyle(style.accent)
                    Text(verbatim: item.text).strikethrough(item.checked)
                        .foregroundStyle(item.checked ? style.secondary : style.ink)
                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .accessibilityLabel(item.checked ? style.t("取消勾选「\(item.text)」", "Uncheck “\(item.text)”") :
                style.t("勾选「\(item.text)」", "Check “\(item.text)”"))
            .accessibilityValue(item.checked ? style.t("已勾选", "Checked") : style.t("未勾选", "Unchecked"))
            .accessibilityIdentifier("chat.checklist.check." + item.id)
            Button(role: .destructive) {
                _ = perform(.remove(itemId: item.id))
            } label: {
                Image(systemName: "xmark").font(.callout).foregroundStyle(style.secondary)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel(style.t("移除「\(item.text)」", "Remove “\(item.text)”"))
            .accessibilityIdentifier("chat.checklist.remove." + item.id)
        }.buttonStyle(.plain)
    }

    @ViewBuilder private var footer: some View {
        if let error = list.error {
            let message = error == .save ? style.t("更改尚未保存。", "Changes haven’t been saved.") :
                style.t("清单已在别处更改。", "This checklist changed elsewhere.")
            Text(message).font(.callout.weight(.medium))
                .onAppear { UIAccessibility.post(notification: .announcement, argument: message) }
            if error == .save {
                Button { _ = perform(.retry) } label: {
                    Text(style.t("重试保存", "Retry save")).frame(minHeight: 44)
                }.accessibilityIdentifier("chat.checklist.retry")
            }
            Button(role: .destructive) { _ = perform(.reload) } label: {
                Text(style.t("放弃更改并重新加载", "Discard edits and reload")).frame(minHeight: 44)
            }.accessibilityIdentifier("chat.checklist.reload")
        } else if list.pending {
            ProgressView(style.t("正在保存…", "Saving…")).frame(maxWidth: .infinity, minHeight: 44)
        } else if list.saved {
            Label(style.t("已保存到应用", "Saved to apps"), systemImage: "checkmark")
                .foregroundStyle(style.accent).frame(maxWidth: .infinity, minHeight: 44)
                .accessibilityIdentifier("chat.checklist.saved")
        } else {
            Button { _ = perform(.save) } label: {
                Text(style.t("保存到应用", "Save to apps")).font(.headline)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .foregroundStyle(style.dark ? Color.black : Color.white)
                    .background(style.accent, in: RoundedRectangle(cornerRadius: style.garden ? 22 : 10))
            }
            .buttonStyle(.plain).accessibilityIdentifier("chat.checklist.save")
        }
    }
}

private struct ChecklistField: UIViewRepresentable {
    let list: NativeChecklist.List
    let style: ChatStyle
    let perform: (NativeChecklistAction) -> Bool
    let focus: (ChecklistEditor) -> Void

    func makeUIView(context: Context) -> ChecklistEditor { ChecklistEditor(frame: .zero) }

    func updateUIView(_ editor: ChecklistEditor, context: Context) {
        editor.performAction = perform
        editor.onFocus = focus
        editor.render(list, style: style)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ChecklistEditor, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite else { return nil }
        let height = uiView.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize).height
        return CGSize(width: width, height: max(44, height))
    }

    static func dismantleUIView(_ editor: ChecklistEditor, coordinator: ()) {
        editor.performAction = nil
        editor.onFocus = nil
    }
}

final class ChecklistEditor: UIStackView, UITextFieldDelegate {
    private let field = UITextField()
    private let add = UIButton(type: .system)
    private var composing = false
    private var itemCount = 0
    private var style: ChatStyle?
    var performAction: ((NativeChecklistAction) -> Bool)?
    var onFocus: ((ChecklistEditor) -> Void)?
    var active: Bool { field.isFirstResponder }

    override init(frame: CGRect) {
        super.init(frame: frame)
        spacing = 8
        field.delegate = self
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.returnKeyType = .done
        field.enablesReturnKeyAutomatically = true
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.accessibilityIdentifier = "chat.checklist.draft"
        field.addTarget(self, action: #selector(changed), for: .editingChanged)
        let symbol = UIImage.SymbolConfiguration(textStyle: .title2)
        add.setImage(UIImage(systemName: "plus.circle.fill", withConfiguration: symbol), for: .normal)
        add.accessibilityIdentifier = "chat.checklist.add"
        add.addTarget(self, action: #selector(submit), for: .touchUpInside)
        add.widthAnchor.constraint(equalToConstant: 44).isActive = true
        add.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        addArrangedSubview(field)
        addArrangedSubview(add)
    }

    required init(coder: NSCoder) { fatalError("Programmatic view") }

    func render(_ list: NativeChecklist.List, style: ChatStyle) {
        if active && itemCount != list.items.count {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.active else { return }
                self.onFocus?(self)
            }
        }
        itemCount = list.items.count
        if self.style != style {
            self.style = style
            tintColor = UIColor(style.accent)
            field.textColor = UIColor(style.ink)
            let label = style.t("添加一项", "Add an item")
            field.accessibilityLabel = label
            field.attributedPlaceholder = NSAttributedString(string: label, attributes: [.foregroundColor: UIColor(style.secondary)])
            add.accessibilityLabel = style.t("添加到清单", "Add to checklist")
        }
        field.isEnabled = !list.full && list.error == nil
        if !composing && field.markedTextRange == nil && field.text != list.draft {
            field.text = list.draft
        }
        updateAdd()
    }

    private func updateAdd() {
        let empty = (field.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        add.isEnabled = field.isEnabled && !composing && !empty
    }

    @objc private func changed() {
        composing = field.markedTextRange != nil
        defer { updateAdd() }
        let text = field.text ?? ""
        let caret = field.selectedTextRange.map { field.offset(from: field.beginningOfDocument, to: $0.start) } ?? text.utf16.count
        guard let draft = NativeChecklist.committedDraft(text, caret: caret, composing: composing) else { return }
        if draft != text {
            field.text = draft
            let offset = max(0, caret - (text.utf16.count - draft.utf16.count))
            if let point = field.position(from: field.beginningOfDocument, offset: offset) {
                field.selectedTextRange = field.textRange(from: point, to: point)
            }
        }
        _ = performAction?(.draft(draft))
    }

    func commit() -> Bool {
        if field.markedTextRange != nil { field.unmarkText() }
        changed()
        return !composing
    }

    @objc func submit() {
        guard field.markedTextRange == nil, !composing, add.isEnabled, commit(),
              let text = field.text, performAction?(.add(text)) == true else { return }
        field.text = ""
        updateAdd()
        field.becomeFirstResponder()
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        submit()
        return false
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { onFocus?(self) }
    func textFieldDidEndEditing(_ textField: UITextField) {
        if composing { changed() }
    }
    func textFieldDidChangeSelection(_ textField: UITextField) {
        if composing && textField.markedTextRange == nil { changed() }
    }
}
