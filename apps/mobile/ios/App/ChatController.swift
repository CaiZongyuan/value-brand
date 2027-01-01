import AVFAudio
import SwiftUI
import UIKit

// Replacing the hosting configuration on each acknowledgement tears down the active IME.
private final class ChatCell: UITableViewCell {
    private final class Model: ObservableObject {
        @Published var bubble: ChatBubble

        init(_ bubble: ChatBubble) { self.bubble = bubble }
    }

    private struct Content: View {
        @ObservedObject var model: Model

        var body: some View { model.bubble.id(model.bubble.row.id) }
    }

    private var model: Model?

    func render(_ bubble: ChatBubble?) {
        guard let bubble, bubble.checklist != nil else {
            model = nil
            contentConfiguration = bubble.map { message in UIHostingConfiguration { message }.margins(.all, 0) }
            return
        }
        if let model, model.bubble.row.id == bubble.row.id {
            model.bubble = bubble
            return
        }
        let message = Model(bubble)
        model = message
        contentConfiguration = UIHostingConfiguration { Content(model: message) }.margins(.all, 0)
    }
}

final class ChatController: UIViewController, UITableViewDelegate, UIGestureRecognizerDelegate {
    private var page: ChatPage
    var pageId: String { page.frame.pageId }
    var emit: (([String: Any]) -> Void)?
    private var style: ChatStyle { ChatStyle(page.frame) }
    private let motion = GardenMotion()
    private var garden: UIHostingController<GardenHome>?
    private var voiceScreen: UIHostingController<ChatVoiceScreen>?
    private var releaseChoice = DictationEnd.edit
    private var backdrop: ChatBackdrop { ChatBackdrop(style: style, home: page.frame.home, motion: motion) }
    private lazy var background = UIHostingController(rootView: backdrop)
    private lazy var header = UIHostingController(rootView: topBar)
    private lazy var navigation = UIHostingController(rootView: tabBar)
    private let composer = ChatComposer(frame: .zero)
    private weak var checklistEditor: ChecklistEditor?
    private let table = UITableView(frame: .zero, style: .plain)
    private let earlier = UIButton(type: .system)
    private let latest = UIButton(type: .system)
    private var following = true
    private var hasNewMessages = false
    private var viewport: CGSize = .zero
    private var scheduledRead = false

    private lazy var source = UITableViewDiffableDataSource<Int, String>(tableView: table) {
        [weak self] table, index, id in
        let cell = table.dequeueReusableCell(withIdentifier: "message", for: index) as! ChatCell
        cell.backgroundColor = .clear
        cell.selectionStyle = .none
        cell.render(self?.bubble(for: id))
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
        navigation.safeAreaRegions = []
        navigation.sizingOptions = .intrinsicContentSize
        navigation.view.backgroundColor = .clear
        let dock = UIStackView(arrangedSubviews: [composer, navigation.view])
        dock.axis = .vertical
        dock.spacing = NavigationLayout.spacing
        table.backgroundColor = .clear
        table.separatorStyle = .none
        table.contentInsetAdjustmentBehavior = .never
        table.keyboardDismissMode = .interactive
        table.rowHeight = UITableView.automaticDimension
        table.estimatedRowHeight = 112
        table.delegate = self
        table.register(ChatCell.self, forCellReuseIdentifier: "message")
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
            dock.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: NavigationLayout.margin),
            dock.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -NavigationLayout.margin),
            dock.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -NavigationLayout.spacing),
            latest.centerXAnchor.constraint(equalTo: table.centerXAnchor),
            latest.bottomAnchor.constraint(equalTo: table.bottomAnchor, constant: -8),
            latest.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        composer.onEdit = { [weak self] text, composing in
            guard let self else { return }
            let couldPrompt = self.page.canPrompt
            if let data = self.page.edit(text, composing: composing) { self.emit?(data) }
            self.interact()
            if couldPrompt != self.page.canPrompt { self.renderGarden() }
            self.composer.renderSubmit(self.page)
        }
        composer.onAction = { [weak self] action in self?.perform(action) }
        composer.onCompose = { [weak self] tool in self?.perform(.compose, tool: tool) }
        composer.onDictate = { [weak self] selection in
            guard let self, self.foreground, self.page.canDictate else { return nil }
            if let editor = self.checklistEditor, editor.active, !editor.commit() { return nil }
            self.releaseChoice = self.page.canSendDictation ? .send : .edit
            self.performVoice(.start(selection))
            return self.page.voice.capture?.id
        }
        composer.onSlide = { [weak self] id, translation, finished in
            guard let self, let capture = self.page.voice.capture, capture.id == id, !capture.released else { return }
            guard let translation, self.foreground else { return self.performVoice(.dictate(id, .cancel)) }
            let choice = DictationEnd.choice(translation: translation, canSend: capture.canSend && self.page.canSendDictation)
            if finished {
                self.performVoice(.dictate(id, choice))
            } else if self.releaseChoice != choice {
                self.releaseChoice = choice
                self.renderVoice()
            }
        }
        let swipe = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(swipedBack))
        swipe.edges = .left
        view.addGestureRecognizer(swipe)
        observeGardenActivity()
        renderControls()
        renderMessages()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateTabVisibility()
        let available = view.keyboardLayoutGuide.layoutFrame.minY - view.safeAreaLayoutGuide.layoutFrame.minY - 16
        composer.availableHeight = page.frame.home == nil ? nil : available
        guard page.frame.home == nil, table.bounds.size != viewport else { return }
        viewport = table.bounds.size
        if let editor = checklistEditor, editor.active {
            reveal(editor)
        } else if following {
            scrollToEnd()
        }
        scheduleRead()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        updateMotion()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        interruptVoice()
        motion.setRunning(false)
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        updateMotion()
    }

    private func observeGardenActivity() {
        let touch = UILongPressGestureRecognizer(target: self, action: #selector(interacted(_:)))
        touch.minimumPressDuration = 0
        touch.cancelsTouchesInView = false
        touch.delaysTouchesEnded = false
        touch.delegate = self
        view.addGestureRecognizer(touch)
        view.addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(interacted(_:))))
        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
        for name in [UIScene.didActivateNotification, UIScene.willDeactivateNotification,
                     UIWindow.didBecomeKeyNotification, UIWindow.didResignKeyNotification,
                     UIAccessibility.reduceMotionStatusDidChangeNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(activityChanged(_:)), name: name, object: nil)
        }
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        page.frame.home != nil
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }

    @objc private func interacted(_ gesture: UIGestureRecognizer) {
        if gesture.state == .began || gesture.state == .changed { interact(at: gesture.location(in: view)) }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        interact()
        super.pressesBegan(presses, with: event)
    }

    private var foreground: Bool {
        guard let window = viewIfLoaded?.window, window.isKeyWindow else { return false }
        return window.windowScene?.activationState == .foregroundActive && parent?.presentedViewController == nil
    }

    private var gardenActive: Bool {
        page.frame.home?.reduced == false && !UIAccessibility.isReduceMotionEnabled && !page.closing && !page.voice.busy && foreground
    }

    @objc nonisolated private func audioInterrupted(_ notification: Notification) {
        guard let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              type == AVAudioSession.InterruptionType.began.rawValue else { return }
        DispatchQueue.main.async { [weak self] in self?.interruptVoice() }
    }

    private func updateMotion() {
        motion.setRunning(gardenActive && page.frame.home?.moving == true)
    }

    @objc private func activityChanged(_ notification: Notification) {
        guard let window = viewIfLoaded?.window else { return }
        if let scene = notification.object as? UIScene, scene !== window.windowScene { return }
        if let changed = notification.object as? UIWindow, changed !== window { return }
        if notification.name == UIScene.willDeactivateNotification || notification.name == UIWindow.didResignKeyNotification {
            interruptVoice()
            motion.setRunning(false)
        } else {
            updateMotion()
            scheduleRead()
        }
    }

    private func interact(at point: CGPoint? = nil) {
        guard gardenActive, motion.interact(at: point, in: view.bounds.size),
              let payload = page.action(.garden, garden: .wake) else { return }
        emit?(payload)
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(submit)),
         UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(goBack))]
    }

    override func accessibilityPerformEscape() -> Bool {
        goBack()
        return true
    }

    @objc private func submit() {
        if let editor = checklistEditor, editor.active {
            editor.submit()
        } else {
            composer.send()
        }
    }
    @objc private func goBack() {
        if page.voice.busy { interruptVoice() }
        else { perform(.back) }
    }
    @objc private func swipedBack(_ swipe: UIScreenEdgePanGestureRecognizer) {
        if swipe.state == .ended && swipe.translation(in: view).x > 60 { goBack() }
    }

    private var topBar: ChatHeader {
        let working = page.rows.values.contains { $0.status == .streaming }
        return ChatHeader(style: style, title: page.frame.title, connection: page.frame.connection,
                          error: page.frame.error, automatic: page.automatic,
                          changeAutomatic: { [weak self] in self?.performVoice(.automatic($0)) },
                          working: working) { [weak self] action in self?.perform(action) }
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

    private func renderGarden() {
        updateMotion()
        guard let home = page.frame.home else {
            guard let garden else { return }
            garden.willMove(toParent: nil)
            garden.view.removeFromSuperview()
            garden.removeFromParent()
            self.garden = nil
            header.view.isHidden = false
            table.isHidden = false
            return
        }
        if let current = garden?.rootView, current.home == home, current.style == style,
           current.title == page.frame.title, current.connection == page.frame.connection,
           current.error == page.frame.error, current.canPrompt == page.canPrompt { return }
        let content = GardenHome(home: home, style: style, title: page.frame.title, connection: page.frame.connection,
                                 error: page.frame.error, canPrompt: page.canPrompt, motion: motion,
                                 perform: { [weak self] action in self?.performGarden(action) },
                                 openFull: { [weak self] in self?.perform(.full) },
                                 reload: { [weak self] in self?.perform(.refresh) })
        if let garden {
            garden.rootView = content
            return
        }
        checklistEditor?.endEditing(true)
        checklistEditor = nil
        following = true
        hasNewMessages = false
        header.view.isHidden = true
        table.isHidden = true
        latest.isHidden = true
        table.tableHeaderView = nil
        source.applySnapshotUsingReloadData(NSDiffableDataSourceSnapshot<Int, String>())
        let controller = UIHostingController(rootView: content)
        garden = controller
        addChild(controller)
        controller.safeAreaRegions = []
        controller.view.backgroundColor = .clear
        controller.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(controller.view)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            controller.view.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            controller.view.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            controller.view.topAnchor.constraint(equalTo: safe.topAnchor),
            controller.view.bottomAnchor.constraint(equalTo: table.bottomAnchor)
        ])
        controller.didMove(toParent: self)
    }

    private func performGarden(_ action: GardenAction) {
        guard page.frame.home != nil else { return }
        interact()
        if action.opensPage && !composer.commit() { return }
        if case .prompt = action, !composer.commit() { return }
        guard let payload = page.action(.garden, garden: action) else { return }
        emit?(payload)
        if case .prompt = action {
            renderGarden()
            composer.focus()
        } else if page.closing {
            beginHandoff()
        }
    }

    func beginHandoff() {
        motion.setRunning(false)
        view.endEditing(true)
        view.isUserInteractionEnabled = false
    }

    func interruptVoice() {
        composer.finishingDictation(.cancel)
        guard let payload = page.interruptVoice() else { return }
        emit?(payload)
        renderVoice()
    }

    private func performVoice(_ action: NativeVoiceAction) {
        guard let payload = page.voiceAction(action) else { return }
        if case .dictate = action, let op = payload["op"] as? String, let choice = DictationEnd(rawValue: op) {
            composer.finishingDictation(choice)
        }
        emit?(payload)
        switch action {
        case .start, .dictate, .call: renderControls()
        case .narrate, .automatic: break
        }
    }

    private func renderVoice() {
        let session = page.voice
        let id = session.current?.id ?? session.capture?.id
        if let screen = voiceScreen, screen.rootView.id != id {
            screen.willMove(toParent: nil)
            screen.view.removeFromSuperview()
            screen.removeFromParent()
            voiceScreen = nil
            UIAccessibility.post(notification: .screenChanged, argument: nil)
        }
        guard let id else { return }
        let content = ChatVoiceScreen(id: id, voice: session.current, title: page.frame.title, style: style,
                                      started: voiceScreen?.rootView.started ?? Date(),
                                      choice: releaseChoice, canSend: session.capture?.canSend == true && page.canSendDictation,
                                      released: session.capture?.released == true,
                                      perform: { [weak self] in self?.performVoice($0) })
        if let voiceScreen {
            voiceScreen.rootView = content
            view.bringSubviewToFront(voiceScreen.view)
            return
        }
        if session.current?.mode == .live { view.endEditing(true) }
        let controller = UIHostingController(rootView: content)
        voiceScreen = controller
        addChild(controller)
        controller.view.frame = view.bounds
        controller.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        controller.view.backgroundColor = .clear
        controller.view.accessibilityViewIsModal = true
        view.addSubview(controller.view)
        controller.didMove(toParent: self)
        UIAccessibility.post(notification: .screenChanged, argument: nil)
    }

    private func reveal(_ editor: ChecklistEditor) {
        guard editor.isDescendant(of: table) else { return }
        var rect = editor.convert(editor.bounds, to: table).insetBy(dx: 0, dy: -8)
        if !latest.isHidden { rect.size.height += latest.bounds.height + 8 }
        table.scrollRectToVisible(rect, animated: false)
    }

    private var latestAssistantID: String? { page.ids.last { page.rows[$0]?.mine == false } }
    private var lastOwnID: String? { page.ids.last { page.rows[$0]?.mine == true } }

    private func bubble(for id: String) -> ChatBubble? {
        guard let row = page.rows[id] else { return nil }
        let quote = row.replyTo.flatMap { page.rows[$0]?.message }
        return ChatBubble(row: row.message, quote: quote, style: style, sending: page.sending,
                          controlling: page.controlling, jump: { [weak self] in self?.jump(to: $0) },
                          perform: { [weak self] in self?.perform($0, id: id) },
                          narration: page.narration(for: id), narrate: { [weak self, version = row.version] operation in
                              guard let self, self.page.rows[id]?.version == version else { return }
                              self.performVoice(.narrate(id, operation))
                          },
                          checklist: page.checklist(for: id),
                          checklistAction: { [weak self, version = row.version] operation in
                              guard let self, self.page.rows[id]?.version == version else { return false }
                              return self.performChecklist(operation, id: id)
                          }, focusChecklist: { [weak self] editor in
                              self?.checklistEditor = editor
                              self?.reveal(editor)
                          },
                          latest: id == latestAssistantID,
                          lastOwn: id == lastOwnID)
    }

    private func performChecklist(_ operation: NativeChecklistAction, id: String) -> Bool {
        if case .save = operation, let editor = checklistEditor, editor.active, !editor.commit() { return false }
        guard let payload = page.action(.checklist, id: id, operation: operation) else { return false }
        emit?(payload)
        switch operation {
        case .draft, .add: refreshChecklist(id)
        default: break
        }
        return true
    }

    private func refreshChecklist(_ id: String) {
        guard let index = source.indexPath(for: id), let cell = table.cellForRow(at: index) as? ChatCell else { return }
        cell.render(bubble(for: id))
    }

    private func perform(_ action: ChatAction, id: String? = nil, tab: ChatTab.ID? = nil, tool: ComposeTool? = nil) {
        if action == .back || action == .full || action == .navigate || action == .compose {
            if let editor = checklistEditor, editor.active, !editor.commit() { return }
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
            if page.closing { beginHandoff() }
            else { renderControls() }
        default:
            break
        }
    }

    func update(_ frame: ChatFrame) -> ChatPage.Update {
        let oldStyle = style
        let oldHome = page.frame.home
        let oldTabs = page.frame.tabs
        let wasClosing = page.closing
        let wasSpeaking = page.voice.busy
        let sending = page.sending
        let controlling = page.controlling
        let last = page.ids.last.flatMap { page.rows[$0]?.message }
        let oldLatestAssistant = latestAssistantID
        let oldLastOwn = lastOwnID
        let personal = page.frame.personal
        let acknowledged = page.acknowledgedChecklists(through: frame.ack)
        let checklistOnly = frame.base != nil && frame.removed.isEmpty && frame.rows.allSatisfy {
            $0.message == page.rows[$0.id]?.message
        }
        let result = page.update(frame)
        guard result == .applied else { return result }
        if page.voice.current != nil && (!foreground || (page.voice.current?.mode == .live && page.voice.interruptedCall)) {
            interruptVoice()
        }
        if wasSpeaking && !page.voice.busy { scheduleRead() }
        view.isUserInteractionEnabled = !page.closing
        if wasClosing && !page.closing { scheduleRead() }
        if oldStyle != style || oldTabs != frame.tabs {
            navigation.rootView = tabBar
            updateTabVisibility()
        }
        if oldStyle != style || oldHome != frame.home {
            background.rootView = backdrop
            parent?.setNeedsStatusBarAppearanceUpdate()
        }
        if oldHome != nil || frame.home != nil {
            renderControls()
            if frame.home == nil { renderMessages() }
            if (oldHome == nil) != (frame.home == nil) {
                UIAccessibility.post(notification: .screenChanged, argument: nil)
            }
            return result
        }
        if !following, last != page.ids.last.flatMap({ page.rows[$0]?.message }) { hasNewMessages = true }
        let refresh = oldStyle != style || personal != frame.personal || sending != page.sending || controlling != page.controlling
        var changes = Set(frame.rows.map(\.id) + frame.removed + acknowledged)
        if oldLatestAssistant != latestAssistantID {
            if let oldLatestAssistant { changes.insert(oldLatestAssistant) }
            if let newLatest = latestAssistantID { changes.insert(newLatest) }
        }
        if oldLastOwn != lastOwnID {
            if let oldLastOwn { changes.insert(oldLastOwn) }
            if let newOwn = lastOwnID { changes.insert(newOwn) }
        }
        if checklistOnly && !refresh && oldLatestAssistant == latestAssistantID && oldLastOwn == lastOwnID &&
            frame.earlier == (table.tableHeaderView != nil) {
            for id in changes { refreshChecklist(id) }
        } else {
            renderMessages(changed: refresh || frame.base == nil ? nil : changes)
        }
        renderControls()
        return result
    }

    private func renderControls() {
        overrideUserInterfaceStyle = style.dark ? .dark : .light
        updateTabVisibility()
        composer.render(page)
        renderGarden()
        renderVoice()
        guard page.frame.home == nil else { return }
        header.rootView = topBar
        earlier.setTitle(style.t("加载更早的消息", "Load earlier messages"), for: .normal)
        earlier.tintColor = UIColor(style.accent)
        earlier.isEnabled = page.canLoadEarlier
        renderLatest()
    }

    private func renderLatest() {
        latest.isHidden = following || page.ids.isEmpty
        guard !latest.isHidden else { return }
        let ambient = style.ambient
        var config = UIButton.Configuration.filled()
        config.cornerStyle = .capsule
        config.image = UIImage(systemName: "arrow.down",
                               withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        config.imagePadding = 6
        config.title = hasNewMessages ? style.t("有新消息", "New messages") : style.t("回到最新", "Jump to latest")
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { source in
            var attributes = source
            attributes.font = Air.uiFont(13.5, .medium, relativeTo: .subheadline)
            return attributes
        }
        config.baseBackgroundColor = UIColor(style.dark ? ambient.solid : ambient.petalStrong)
        config.baseForegroundColor = UIColor(hasNewMessages ? ambient.accent : ambient.ink)
        config.background.strokeColor = UIColor(ambient.edge)
        config.background.strokeWidth = 0.5
        latest.configuration = config
        latest.layer.shadowColor = UIColor(ambient.shadow).cgColor
        latest.layer.shadowOpacity = style.dark ? 0.3 : 0.14
        latest.layer.shadowRadius = 8
        latest.layer.shadowOffset = CGSize(width: 0, height: 6)
    }

    private func renderMessages(changed: Set<String>? = nil) {
        guard page.frame.home == nil else { return }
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
        if let editor = checklistEditor, editor.active {
            reveal(editor)
        } else if following {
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

    private func scheduleRead() {
        guard page.frame.home == nil, !page.voice.busy, !scheduledRead else { return }
        scheduledRead = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduledRead = false
            guard self.page.frame.home == nil, let window = self.view.window, window.isKeyWindow, self.table.bounds.height > 0,
                  window.windowScene?.activationState == .foregroundActive,
                  self.parent?.presentedViewController == nil else { return }
            let visible = self.table.indexPathsForVisibleRows ?? []
            let seq = visible.compactMap { self.source.itemIdentifier(for: $0) }
                .compactMap { self.page.rows[$0]?.seq }.max()
            if let seq, let event = self.page.action(.read, seq: seq) { self.emit?(event) }
        }
    }
}
