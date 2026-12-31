import SwiftUI
import UIKit

final class ChatController: UIViewController, UITableViewDelegate {
    private var page: ChatPage
    var pageId: String { page.frame.pageId }
    var emit: (([String: Any]) -> Void)?
    private var style: ChatStyle { ChatStyle(page.frame) }
    private lazy var background = UIHostingController(rootView: ChatBackdrop(style: style))
    private lazy var header = UIHostingController(rootView: topBar)
    private lazy var navigation = UIHostingController(rootView: tabBar)
    private let composer = ChatComposer(frame: .zero)
    private let table = UITableView(frame: .zero, style: .plain)
    private let earlier = UIButton(type: .system)
    private let latest = UIButton(type: .system)
    private var following = true
    private var hasNewMessages = false
    private var viewport: CGSize = .zero
    private var scheduledRead = false

    private lazy var source = UITableViewDiffableDataSource<Int, String>(tableView: table) {
        [weak self] table, index, id in
        let cell = table.dequeueReusableCell(withIdentifier: "message", for: index)
        cell.backgroundColor = .clear
        cell.selectionStyle = .none
        cell.contentConfiguration = self?.configuration(for: id)
        return cell
    }

    init(page: ChatPage) {
        self.page = page
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("Programmatic controller") }

    override var preferredStatusBarStyle: UIStatusBarStyle { style.dark ? .lightContent : .darkContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.accessibilityViewIsModal = true
        addChild(background)
        background.view.frame = view.bounds
        background.view.autoresizingMask = [.flexibleHeight, .flexibleWidth]
        view.addSubview(background.view)
        background.didMove(toParent: self)

        addChild(header)
        header.sizingOptions = .intrinsicContentSize
        header.view.backgroundColor = .clear
        addChild(navigation)
        navigation.sizingOptions = .intrinsicContentSize
        navigation.view.backgroundColor = .clear
        let dock = UIStackView(arrangedSubviews: [composer, navigation.view])
        dock.axis = .vertical
        dock.spacing = 8
        table.backgroundColor = .clear
        table.separatorStyle = .none
        table.contentInsetAdjustmentBehavior = .never
        table.keyboardDismissMode = .interactive
        table.rowHeight = UITableView.automaticDimension
        table.estimatedRowHeight = 112
        table.delegate = self
        table.register(UITableViewCell.self, forCellReuseIdentifier: "message")
        earlier.addTarget(self, action: #selector(loadEarlier), for: .touchUpInside)
        latest.addTarget(self, action: #selector(jumpToLatest), for: .touchUpInside)
        latest.isHidden = true

        for child in [header.view!, table, dock, latest] {
            child.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(child)
        }
        header.didMove(toParent: self)
        navigation.didMove(toParent: self)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            header.view.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            header.view.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            header.view.topAnchor.constraint(equalTo: safe.topAnchor),
            table.topAnchor.constraint(equalTo: header.view.bottomAnchor),
            table.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            table.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            table.bottomAnchor.constraint(equalTo: dock.topAnchor, constant: -8),
            dock.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 12),
            dock.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
            dock.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -8),
            latest.centerXAnchor.constraint(equalTo: table.centerXAnchor),
            latest.bottomAnchor.constraint(equalTo: table.bottomAnchor, constant: -8),
            latest.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        composer.onEdit = { [weak self] text, composing in
            guard let self else { return }
            if let data = self.page.edit(text, composing: composing) { self.emit?(data) }
            self.composer.renderSubmit(self.page)
        }
        composer.onAction = { [weak self] action in self?.perform(action) }
        composer.onCompose = { [weak self] tool in self?.perform(.compose, tool: tool) }
        let swipe = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(swipedBack))
        swipe.edges = .left
        view.addGestureRecognizer(swipe)
        NotificationCenter.default.addObserver(self, selector: #selector(sceneActivated(_:)),
                                               name: UIScene.didActivateNotification, object: nil)
        renderControls()
        renderMessages()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateTabVisibility()
        guard table.bounds.size != viewport else { return }
        viewport = table.bounds.size
        if following { scrollToEnd() }
        scheduleRead()
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(submit)),
         UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(goBack))]
    }

    override func accessibilityPerformEscape() -> Bool {
        goBack()
        return true
    }

    @objc private func submit() { composer.send() }
    @objc private func goBack() { perform(.back) }
    @objc private func swipedBack(_ swipe: UIScreenEdgePanGestureRecognizer) {
        if swipe.state == .ended && swipe.translation(in: view).x > 60 { goBack() }
    }

    private var topBar: ChatHeader {
        ChatHeader(style: style, title: page.frame.title, connection: page.frame.connection,
                   error: page.frame.error) { [weak self] action in self?.perform(action) }
    }

    private var tabBar: ChatTabBar {
        ChatTabBar(style: style, tabs: page.frame.tabs ?? []) { [weak self] tab in
            self?.perform(.navigate, tab: tab)
        }
    }

    private func updateTabVisibility() {
        let keyboard = view.keyboardLayoutGuide.layoutFrame.minY < view.safeAreaLayoutGuide.layoutFrame.maxY - 1
        let hidden = keyboard || page.frame.tabs?.isEmpty != false
        if navigation.view.isHidden != hidden { navigation.view.isHidden = hidden }
    }

    private func configuration(for id: String) -> UIContentConfiguration? {
        guard let row = page.rows[id] else { return nil }
        let quote = row.replyTo.flatMap { page.rows[$0] }
        let bubble = ChatBubble(row: row, quote: quote, style: style, sending: page.sending,
                                controlling: page.controlling, jump: { [weak self] in self?.jump(to: $0) },
                                perform: { [weak self] in self?.perform($0, id: id) })
        return UIHostingConfiguration { bubble }.margins(.all, 0)
    }

    private func perform(_ action: ChatAction, id: String? = nil, tab: ChatTab.ID? = nil, tool: ComposeTool? = nil) {
        if action == .back || action == .full || action == .navigate || action == .compose {
            guard composer.commit() else { return }
        }
        let kind: ChatAction = action == .send && page.retrying ? .retry : action
        guard let payload = page.action(kind, id: id, tab: tab, tool: tool) else { return }
        emit?(payload)
        switch kind {
        case .reply, .clearReply:
            composer.renderSubmit(page)
            composer.focus()
        case .send, .retry, .stop, .regenerate:
            composer.render(page)
            renderMessages()
        case .back, .full, .navigate, .compose:
            view.endEditing(true)
            view.isUserInteractionEnabled = false
        default:
            break
        }
    }

    func update(_ frame: ChatFrame) -> ChatPage.Update {
        let oldStyle = style
        let oldTabs = page.frame.tabs
        let sending = page.sending
        let controlling = page.controlling
        let last = page.ids.last.flatMap { page.rows[$0] }
        let result = page.update(frame)
        guard result == .applied else { return result }
        view.isUserInteractionEnabled = !page.closing
        if oldStyle != style || oldTabs != frame.tabs {
            navigation.rootView = tabBar
            updateTabVisibility()
        }
        if oldStyle != style {
            background.rootView = ChatBackdrop(style: style)
            parent?.setNeedsStatusBarAppearanceUpdate()
        }
        if !following, last != page.ids.last.flatMap({ page.rows[$0] }) { hasNewMessages = true }
        let refresh = oldStyle != style || sending != page.sending || controlling != page.controlling
        if frame.base == nil || !frame.rows.isEmpty || !frame.removed.isEmpty || refresh ||
            frame.earlier != (table.tableHeaderView != nil) {
            let changes = Set(frame.rows.map(\.id) + frame.removed)
            renderMessages(changed: refresh || frame.base == nil ? nil : changes)
        }
        renderControls()
        return result
    }

    private func renderControls() {
        overrideUserInterfaceStyle = style.dark ? .dark : .light
        updateTabVisibility()
        header.rootView = topBar
        composer.render(page)
        earlier.setTitle(style.t("加载更早的消息", "Load earlier messages"), for: .normal)
        earlier.tintColor = UIColor(style.accent)
        earlier.isEnabled = page.canLoadEarlier
        renderLatest()
    }

    private func renderLatest() {
        latest.isHidden = following || page.ids.isEmpty
        guard !latest.isHidden else { return }
        var config = UIButton.Configuration.filled()
        config.cornerStyle = .capsule
        config.image = UIImage(systemName: "arrow.down")
        config.imagePadding = 8
        config.title = hasNewMessages ? style.t("有新消息", "New messages") : style.t("回到最新", "Jump to latest")
        config.baseBackgroundColor = UIColor(style.accent)
        config.baseForegroundColor = style.dark ? .black : .white
        latest.configuration = config
    }

    private func renderMessages(changed: Set<String>? = nil) {
        let visible = table.indexPathsForVisibleRows ?? []
        let anchor = visible.first { index in
            guard let id = source.itemIdentifier(for: index) else { return false }
            return page.rows[id] != nil
        }
        let anchorID = anchor.flatMap { source.itemIdentifier(for: $0) }
        let offset = anchor.map { table.rectForRow(at: $0).minY - table.contentOffset.y } ?? 0
        if page.frame.earlier != (table.tableHeaderView != nil) {
            earlier.frame = CGRect(x: 0, y: 0, width: table.bounds.width, height: 44)
            table.tableHeaderView = page.frame.earlier ? earlier : nil
        }
        let retained = visible.compactMap { source.itemIdentifier(for: $0) }.filter { id in
            guard let row = page.rows[id] else { return false }
            guard let changed else { return true }
            return changed.contains(id) || row.replyTo.map(changed.contains) == true
        }
        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(page.ids)
        snapshot.reconfigureItems(retained)
        source.apply(snapshot, animatingDifferences: false)
        table.layoutIfNeeded()
        if following {
            scrollToEnd()
        } else if let anchorID, let index = source.indexPath(for: anchorID) {
            if table.cellForRow(at: index) == nil {
                table.scrollToRow(at: index, at: .top, animated: false)
                table.layoutIfNeeded()
            }
            let y = table.rectForRow(at: index).minY - offset
            table.contentOffset.y = max(0, min(y, table.contentSize.height - table.bounds.height))
        }
        scheduleRead()
    }

    @objc private func loadEarlier() {
        guard page.canLoadEarlier else { return }
        following = false
        earlier.isEnabled = false
        perform(.earlier)
        renderLatest()
    }

    private func jump(to id: String) {
        guard let index = source.indexPath(for: id) else { return }
        following = false
        table.scrollToRow(at: index, at: .middle, animated: false)
        UIAccessibility.post(notification: .layoutChanged, argument: table.cellForRow(at: index))
        renderLatest()
        scheduleRead()
    }

    @objc private func jumpToLatest() {
        following = true
        hasNewMessages = false
        scrollToEnd()
        renderLatest()
        scheduleRead()
    }

    private func scrollToEnd() {
        guard table.bounds.height > 0, let id = page.ids.last, let index = source.indexPath(for: id) else { return }
        table.scrollToRow(at: index, at: .bottom, animated: false)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard table.isDragging || table.isDecelerating else { return }
        let atEnd = table.contentSize.height - table.bounds.maxY <= 24
        if following != atEnd {
            following = atEnd
            if atEnd { hasNewMessages = false }
            renderLatest()
        }
        scheduleRead()
    }

    @objc private func sceneActivated(_ notification: Notification) { scheduleRead() }

    private func scheduleRead() {
        guard !scheduledRead else { return }
        scheduledRead = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduledRead = false
            guard let window = self.view.window, window.isKeyWindow, self.table.bounds.height > 0,
                  window.windowScene?.activationState == .foregroundActive,
                  self.parent?.presentedViewController == nil else { return }
            let visible = self.table.indexPathsForVisibleRows ?? []
            let seq = visible.compactMap { self.source.itemIdentifier(for: $0) }
                .compactMap { self.page.rows[$0]?.seq }.max()
            if let seq, let event = self.page.action(.read, seq: seq) { self.emit?(event) }
        }
    }
}
