import SwiftUI
import UIKit

struct ChatChecklist<Original: View>: View {
    let list: NativeChecklist.List
    let style: ChatStyle
    let original: Original
    let perform: (NativeChecklistAction) -> Bool
    let focus: (ChecklistEditor) -> Void
    @State private var expanded = false

    private var ambient: Ambient { style.ambient }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: style.garden ? 22 : 16, style: .continuous)
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: list.title).airHeadline()
                .foregroundStyle(style.ink)
                .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            summary
            progressBar
            Rectangle().fill(ambient.hair).frame(height: 0.5)
            VStack(spacing: 0) {
                ForEach(list.items) { item in
                    itemRow(item)
                }
            }.disabled(list.error != nil)
            ChecklistField(list: list, style: style, perform: perform, focus: focus)
            if list.full {
                let limit = NativeChecklist.itemLimit
                Text(style.t("最多 \(limit) 项", "Limit of \(limit) items")).airCaption().foregroundStyle(style.secondary)
            }
            footer
            DisclosureGroup(isExpanded: $expanded) {
                original
            } label: {
                Text(expanded ? style.t("收起原回复", "Hide original reply") : style.t("查看原回复", "View original reply"))
                    .airSecondary(.medium).foregroundStyle(style.accent).frame(minHeight: 44)
            }
        }
        .padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 6)
        .petal(when: style.garden, shape, strong: true)
        .background {
            if !style.garden {
                shape.fill(style.paper)
                    .overlay(shape.stroke(style.checklistEdge, lineWidth: 0.5))
            }
        }
        .environment(\.ambient, ambient)
        .accessibilityElement(children: .contain)
    }

    private var summary: some View {
        let done = list.items.filter(\.checked).count
        let total = list.items.count
        return HStack(spacing: 8) {
            Text("\(done) / \(total)").monospacedDigit().fixedSize()
                .foregroundStyle(style.accent)
                .accessibilityLabel(style.t("已完成 \(done) 项，共 \(total) 项", "\(done) of \(total) completed"))
            Spacer(minLength: 0)
            Text(style.t("更改仅保存在本机", "Edits stay on this device"))
                .foregroundStyle(style.secondary)
                .multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
        }.airCaption()
    }

    private var progressBar: some View {
        let done = list.items.filter(\.checked).count
        let ratio = list.items.isEmpty ? 0 : CGFloat(done) / CGFloat(list.items.count)
        return GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(ambient.hair)
                Capsule()
                    .fill(LinearGradient(colors: [ambient.accentSoft, ambient.accentBright],
                                         startPoint: .leading, endPoint: .trailing))
                    .frame(width: proxy.size.width * ratio)
            }
        }
        .frame(height: 3)
        .clipShape(Capsule())
        .accessibilityHidden(true)
    }

    private func itemRow(_ item: NativeChecklist.Item) -> some View {
        HStack(spacing: 4) {
            Button {
                _ = perform(.check(itemId: item.id, checked: !item.checked))
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: item.checked ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 19, weight: .regular))
                        .foregroundStyle(item.checked ? style.accent : style.tertiary)
                    Text(verbatim: item.text).airCallout().strikethrough(item.checked)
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
                Image(systemName: "xmark").font(.system(size: 14, weight: .medium)).foregroundStyle(style.tertiary)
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
            VStack(alignment: .leading, spacing: 8) {
                Text(message).airSecondary(.medium).foregroundStyle(style.dark ? Air.rose : Air.danger)
                    .onAppear { UIAccessibility.post(notification: .announcement, argument: message) }
                HStack(spacing: 8) {
                    if error == .save {
                        Button { _ = perform(.retry) } label: {
                            primaryFace(style.t("重试保存", "Retry save"))
                        }
                        .buttonStyle(AirPress())
                        .accessibilityIdentifier("chat.checklist.retry")
                    }
                    Button(role: .destructive) { _ = perform(.reload) } label: {
                        Text(style.t("放弃更改并重新加载", "Discard edits and reload"))
                            .airSecondary(.medium)
                            .foregroundStyle(style.dark ? Air.rose : Air.danger)
                            .padding(.horizontal, 14).frame(minHeight: 44)
                            .background(style.dark ? Air.rose.opacity(0.16) : Air.dangerWash,
                                        in: Capsule())
                    }
                    .buttonStyle(AirPress())
                    .accessibilityIdentifier("chat.checklist.reload")
                }
            }
        } else if list.pending {
            ProgressView(style.t("正在保存…", "Saving…")).frame(maxWidth: .infinity, minHeight: 44)
        } else if list.saved {
            Label(style.t("已保存到应用", "Saved to apps"), systemImage: "checkmark")
                .airSecondary(.medium)
                .foregroundStyle(style.garden ? Air.leaf : style.accent)
                .frame(maxWidth: .infinity, minHeight: 44)
                .accessibilityIdentifier("chat.checklist.saved")
        } else {
            Button { _ = perform(.save) } label: {
                primaryFace(style.t("保存到应用", "Save to apps"), fullWidth: true)
            }
            .buttonStyle(AirPress())
            .accessibilityIdentifier("chat.checklist.save")
        }
    }

    /// Primary button: soft sky gradient `#EAF2FF -> #D9E7FD` with `#2A5FC2` ink in Fioly Air.
    private func primaryFace(_ title: String, fullWidth: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: style.garden ? 18 : 12, style: .continuous)
        return Text(title)
            .modifier(AirFont(15, .medium, relativeTo: .callout, lineHeight: 22))
            .padding(.horizontal, 16)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: 44)
            .foregroundStyle(style.garden ? (style.dark ? ambient.accent : Air.primaryInk) : (style.dark ? Color.black : Color.white))
            .background {
                if style.garden {
                    if style.dark {
                        shape.fill(ambient.accentWash)
                    } else {
                        shape.fill(LinearGradient(colors: [Air.primaryTop, Air.primaryBottom],
                                                  startPoint: .top, endPoint: .bottom))
                            .shadow(color: Air.sky600.opacity(0.22), radius: 8, y: 4)
                    }
                } else {
                    shape.fill(style.accent)
                }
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
        alignment = .center
        field.delegate = self
        field.font = Air.uiFont(15, .regular, relativeTo: .callout)
        field.adjustsFontForContentSizeCategory = true
        field.returnKeyType = .done
        field.enablesReturnKeyAutomatically = true
        field.layer.cornerRadius = 14
        field.layer.cornerCurve = .continuous
        field.layer.borderWidth = 0.5
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
        field.leftViewMode = .always
        field.rightView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
        field.rightViewMode = .always
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.accessibilityIdentifier = "chat.checklist.draft"
        field.addTarget(self, action: #selector(changed), for: .editingChanged)
        let symbol = UIImage.SymbolConfiguration(pointSize: 20, weight: .medium)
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
            let ambient = style.ambient
            tintColor = UIColor(style.accent)
            field.textColor = UIColor(style.ink)
            field.backgroundColor = UIColor(ambient.cloud)
            updateBorder()
            let label = style.t("添加一项", "Add an item")
            field.accessibilityLabel = label
            field.attributedPlaceholder = NSAttributedString(string: label, attributes: [.foregroundColor: UIColor(style.tertiary)])
            add.accessibilityLabel = style.t("添加到清单", "Add to checklist")
        }
        field.isEnabled = !list.full && list.error == nil
        if !composing && field.markedTextRange == nil && field.text != list.draft {
            field.text = list.draft
        }
        updateAdd()
    }

    private func updateBorder() {
        guard let style else { return }
        let ambient = style.ambient
        field.layer.borderWidth = active ? 1.5 : 0.5
        field.layer.borderColor = UIColor(active ? ambient.accentSoft : ambient.hair).cgColor
        field.backgroundColor = UIColor(active && !style.dark ? Color.white : ambient.cloud)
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

    func textFieldDidBeginEditing(_ textField: UITextField) {
        updateBorder()
        onFocus?(self)
    }
    func textFieldDidEndEditing(_ textField: UITextField) {
        updateBorder()
        if composing { changed() }
    }
    func textFieldDidChangeSelection(_ textField: UITextField) {
        if composing && textField.markedTextRange == nil { changed() }
    }
}
