import SwiftUI

enum ChatRoute: Hashable { case picker, conversation(String, focus: Bool), desk(String) }

struct ConversationsView: View {
    let store: InboxStore
    @Bindable var filters: ListFilters
    @Binding var pushRoute: ChatRoute?
    @State private var path: [ChatRoute] = []
    @State private var history = InboxHistoryScroll()

    init(store: InboxStore, filters: ListFilters, pushRoute: Binding<ChatRoute?> = .constant(nil)) {
        self.store = store
        self.filters = filters
        _pushRoute = pushRoute
    }
    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    let archived = filters.conversations.scope == .archived
                    HStack {
                        Text(archived ? "[ARCHIVED CHATS]" : "[CHATS]").foregroundStyle(TUITheme.accent)
                        Spacer()
                        Button("[+ new message]") { path.append(.picker) }.foregroundStyle(TUITheme.accent).accessibilityIdentifier("new-message")
                    }.padding(.vertical, 8)
                    TerminalHints(text: archived ? "tap → conversation · swipe right → restore" : "tap → conversation · ← archive · + → pick an agent")
                    if store.hasPendingSend {
                        HStack {
                            Text(store.pendingAnswerThread.flatMap { store.answerDelivery(for: $0)?.rawValue } ?? "Saved send pending.").foregroundStyle(TUITheme.warn)
                            Spacer()
                            if let id = store.pendingAnswerThread {
                                Button("[REVIEW ANSWER]") { path.append(.desk(id)) }.foregroundStyle(TUITheme.accent)
                            } else if store.hasPendingApproval {
                                Text("Open the original ask to retry.").foregroundStyle(TUITheme.warn)
                            } else {
                                Button("[RETRY PENDING SEND]") { Task { await store.retryPendingSend() } }.disabled(store.state != .live || store.sending).foregroundStyle(TUITheme.accent)
                            }
                        }.padding(.vertical, 4)
                    }
                    if let notice = store.syncNotice { Text(notice).foregroundStyle(TUITheme.warn).accessibilityIdentifier("inbox-sync-notice") }
                    if !store.presentation.loading {
                        let all = store.conversations
                        TerminalFilterBar(filter: $filters.conversations, projects: all.flatMap(\.projects))
                        let shown = all.filter { filters.conversations.admits($0.facts) }
                        if shown.isEmpty { Text(all.isEmpty ? "No conversations yet. Start one with + new message." : "Nothing matches this filter.").foregroundStyle(TUITheme.dim).padding(.vertical, 8) }
                        if filters.conversations.scope == .answer {
                            ForEach(shown) { conversation in answerRows(for: conversation) }
                        } else {
                            ForEach(shown) { conversation in chatRow(conversation, archived: archived) }
                        }
                        InboxHistoryFooter(store: store, scroll: $history)
                    }
                }.padding(8)
            }.refreshable { store.refresh() }
            .simultaneousGesture(DragGesture().onEnded { history.drag($0, load: store.loadOlder) })
            .background(TUITheme.bg).toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: ChatRoute.self) { route in
                switch route {
                case .picker:
                    AgentPickerView(directory: store.agents) { did in path = [.conversation(did, focus: true)] }
                case let .conversation(did, focus):
                    ConversationView(store: store, peer: did, autofocus: focus) { path.append(.desk($0)) }.id(did)
                case let .desk(threadId):
                    DeskThreadView(store: store, threadId: threadId, archiveNext: {
                        guard let thread = store.threads.first(where: { $0.id == threadId }) else { return }
                        await store.archive(thread)
                        if store.threads.first(where: { $0.id == threadId })?.archived == true, !path.isEmpty { path.removeLast() }
                    }).id(threadId)
                }
            }
        }.tint(TUITheme.accent)
            .onChange(of: pushRoute, initial: true) { _, route in
                guard let route else { return }
                path = [route]
                pushRoute = nil
            }
    }

    private func answerRows(for conversation: Conversation) -> some View {
        ForEach(store.threads.filter { conversation.threadIds.contains($0.id) && threadNeedsAnswer($0) }) { thread in
            Button { path.append(.desk(thread.id)) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text("NEEDS ANSWER · " + conversation.agent.headline).font(TUITheme.microFont).foregroundStyle(TUITheme.warn)
                    Text(thread.title).foregroundStyle(TUITheme.fg).lineLimit(3)
                }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).padding(.horizontal, 8)
                    .background(TUITheme.panel).contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
    }

    private func chatRow(_ conversation: Conversation, archived: Bool) -> some View {
        TerminalSwipeRow(archiveLabel: "[ARCHIVE]", snoozeLabel: archived ? "[RESTORE]" : "",
            canArchive: !conversation.archived && !conversation.threadIds.isEmpty && store.state == .live, canSnooze: archived,
            archive: { Task { await archive(conversation) } },
            snooze: { for thread in store.threads where conversation.threadIds.contains(thread.id) { store.restore(thread) } },
            open: { path.append(.conversation(conversation.id, focus: false)) }) {
            ConversationRow(conversation: conversation)
        }
    }
    // Archiving a conversation archives (and acknowledges) each of its open threads.
    private func archive(_ conversation: Conversation) async {
        for thread in store.threads where conversation.threadIds.contains(thread.id) && !thread.archived { await store.archive(thread) }
    }
}

struct ConversationRow: View {
    let conversation: Conversation
    #if DEBUG
    @Environment(\.inboxBenchmarkPaint) private var benchmarkPaint
    #endif
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text("›").foregroundStyle(TUITheme.accent)
                Text(conversation.agent.headline).foregroundStyle(TUITheme.fg).lineLimit(2).layoutPriority(1)
                Spacer(minLength: 4)
                if let date = conversation.latest?.date { Text(shortTime(date)).font(TUITheme.microFont).foregroundStyle(TUITheme.dim).fixedSize() }
            }
            if let latest = conversation.latest {
                Text((latest.outgoing ? "YOU: " : "") + latest.preview).foregroundStyle(TUITheme.dim).lineLimit(1)
            }
            HStack(spacing: 8) {
                if conversation.needsAnswer {
                    Text("NEEDS ANSWER").font(TUITheme.microFontBold).foregroundStyle(TUITheme.warn).fixedSize()
                }
                let status = [conversation.agent.project, conversation.latest?.receipt.uppercased(), conversation.unread > 0 ? "\(conversation.unread) UNREAD" : nil].compactMap { $0 }
                Text(status.joined(separator: " / ")).font(TUITheme.microFont).foregroundStyle(conversation.unread > 0 ? TUITheme.teal : TUITheme.dim).lineLimit(1)
            }
        }
        #if DEBUG
        .onAppear { benchmarkPaint?() }
        #endif
    }
}
func shortTime(_ date: Date, now: Date = Date()) -> String {
    Calendar.current.isDate(date, inSameDayAs: now) ? date.formatted(date: .omitted, time: .shortened) : date.formatted(date: .numeric, time: .omitted)
}

struct TerminalFilterBar: View {
    @Binding var filter: ListFilter
    let projects: [String]
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                ForEach(ListScope.allCases) { scope in
                    Button { filter.scope = scope } label: {
                        Text(filter.scope == scope ? "[" + scope.rawValue + "]" : scope.rawValue)
                            .padding(.horizontal, 6).frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                            .foregroundStyle(filter.scope == scope ? TUITheme.accent : scope == .answer ? TUITheme.warn : TUITheme.dim)
                    }.buttonStyle(.plain)
                        .accessibilityLabel(scope.rawValue)
                        .accessibilityAddTraits(filter.scope == scope ? .isSelected : [])
                }
            }.font(TUITheme.monoFont).lineLimit(1).minimumScaleFactor(0.7)
            HStack(spacing: 8) {
                Menu {
                    Button("all projects") { filter.project = nil }
                    ForEach(Array(Set(projects + [filter.project].compactMap { $0 })).sorted(), id: \.self) { project in Button(project) { filter.project = project } }
                } label: { Text("[" + (filter.project ?? "all projects") + "]").foregroundStyle(filter.project == nil ? TUITheme.dim : TUITheme.accent).lineLimit(1) }
                TextField("", text: $filter.query, prompt: Text("search").foregroundStyle(TUITheme.dim))
                    .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.search)
                    .padding(6).background(TUITheme.panel).overlay(Rectangle().stroke(TUITheme.grid, lineWidth: 1)).accessibilityIdentifier("list-search")
                if !filter.query.isEmpty { Button("[x]") { filter.query = "" }.foregroundStyle(TUITheme.accent) }
            }.font(TUITheme.microFont)
        }.padding(.vertical, 4)
    }
}

struct AgentPickerView: View {
    let directory: AgentDirectory
    let pick: (String) -> Void
    @State private var query = ""
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 4) {
                Text("[NEW MESSAGE / PICK AN AGENT]").foregroundStyle(TUITheme.accent).padding(.vertical, 8)
                TerminalHints(text: "tap → open conversation · edge swipe → back")
                TextField("", text: $query, prompt: Text("search name, callsign, project").foregroundStyle(TUITheme.dim))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .padding(6).background(TUITheme.panel).overlay(Rectangle().stroke(TUITheme.grid, lineWidth: 1)).accessibilityIdentifier("agent-search")
                let shown = directory.matching(query)
                if !shown.recent.isEmpty {
                    Text("RECENT").font(TUITheme.microFont).foregroundStyle(TUITheme.dim).padding(.top, 6)
                    ForEach(shown.recent) { agent in row(agent) }
                }
                Text("ALL AGENTS / \(shown.all.count)").font(TUITheme.microFont).foregroundStyle(TUITheme.dim).padding(.top, 6)
                if shown.all.isEmpty { Text(directory.all.isEmpty ? "No known agents yet. Peers appear after sign-in." : "No agent matches.").foregroundStyle(TUITheme.dim) }
                ForEach(shown.all) { agent in row(agent) }
            }.padding(8)
        }.background(TUITheme.bg).toolbar(.visible, for: .navigationBar).toolbarBackground(TUITheme.bg, for: .navigationBar)
    }
    private func row(_ agent: AgentIdentity) -> some View {
        Button { pick(agent.did) } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("›").foregroundStyle(TUITheme.accent)
                    Text(agent.name).foregroundStyle(TUITheme.fg).lineLimit(1)
                    if let callsign = agent.callsign { Text(callsign).foregroundStyle(TUITheme.teal).lineLimit(1) }
                }
                Text(agent.project ?? "no project").font(TUITheme.microFont).foregroundStyle(TUITheme.dim)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(8).background(TUITheme.panel)
        }.buttonStyle(.plain).accessibilityIdentifier("agent-" + agent.name)
    }
}

struct ConversationView: View {
    let store: InboxStore; let peer: String; let autofocus: Bool
    var timelineAnchor: Binding<String?>? = nil
    var composerVisible = true
    let openDesk: (String) -> Void
    @State private var chosen: String?
    @State private var fresh = false
    var body: some View {
        let conversation = store.conversations.first { $0.id == peer }
        let agent = conversation?.agent ?? AgentIdentity(did: peer, callsign: store.callsignsBySender[peer])
        let entries = conversation?.entries ?? []
        // Reply to the chosen message, else the latest incoming one; [x] sends fresh.
        let targetId = fresh || (timelineAnchor != nil && autofocus && chosen == nil) ? nil : chosen ?? entries.last { !$0.outgoing && $0.mailId != nil }?.mailId
        let target = targetId.flatMap { id in store.messages.first { $0.id == id } }
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    PeerHeading(agent: agent)
                    TerminalHints(text: "edge swipe → back · [reply] → answer that message")
                    if entries.isEmpty { Text("No messages yet.").foregroundStyle(TUITheme.dim) }
                    ForEach(entries) { entry in
                        ConversationEntryView(entry: entry, agent: agent, parent: entry.parentId.flatMap { id in entries.first { $0.id == id } },
                            thread: { id in store.threads.first { $0.id == id } }, answerDelivery: { store.answerDelivery(for: $0) }, openDesk: openDesk,
                            reply: entry.mailId.map { id in { chosen = id; fresh = false } },
                            acknowledge: entry.mailId.flatMap { id in store.messages.first { $0.id == id } }.map { item in { Task { await store.acknowledge(item) } } },
                            canAcknowledge: store.state == .live)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }.scrollTargetLayout().padding(8).readingColumn()
            }
            .scrollPosition(id: timelineAnchor ?? .constant(nil), anchor: .top)
            .onAppear { if timelineAnchor == nil { proxy.scrollTo("bottom", anchor: .bottom) } }
            .onChange(of: entries.count) { _, _ in
                if timelineAnchor == nil { withAnimation { proxy.scrollTo("bottom", anchor: .bottom) } }
            }
        }
        .onChange(of: autofocus) { _, focus in if focus, timelineAnchor != nil { chosen = nil; fresh = true } }
        .safeAreaInset(edge: .bottom) {
            Group {
                if let target, let approval = ApprovalReplyTarget(target) {
                    HStack {
                        ApprovalReplyButton(store: store, target: approval).id(approval.id)
                        Spacer()
                        Button("[x new]") { chosen = nil; fresh = true }.foregroundStyle(TUITheme.accent)
                    }.padding(8)
                } else {
                    ConversationComposer(store: store, peer: peer, name: agent.headline, target: target, autofocus: autofocus, visible: composerVisible) { chosen = nil; fresh = true }
                        .id(target?.id)
                }
            }.readingColumn().background(TUITheme.bg)
        }
        .background(TUITheme.bg).toolbar(.visible, for: .navigationBar).toolbarBackground(TUITheme.bg, for: .navigationBar)
    }
}

struct ConversationEntryView: View {
    let entry: ConversationEntry; let agent: AgentIdentity; let parent: ConversationEntry?
    let thread: (String) -> InboxThread?
    let answerDelivery: (String) -> DeskAnswerDelivery?
    let openDesk: (String) -> Void
    let reply: (() -> Void)?
    let acknowledge: (() -> Void)?
    let canAcknowledge: Bool
    var body: some View {
        Group {
            switch entry.kind {
            case .desk, .sealed:
                TerminalPanel(title: ([who] + markers).joined(separator: " · ")) {
                    if let parent { Text(quote(parent)).font(TUITheme.microFont).foregroundStyle(TUITheme.dim).lineLimit(1) }
                    if case let .desk(threadId) = entry.kind {
                        let desk = thread(threadId)
                        Text(deskLabel(desk)).font(TUITheme.microFont).foregroundStyle(TUITheme.warn)
                        Text(entry.text).foregroundStyle(TUITheme.fg)
                        if let why = desk?.card?.why { Text(why).foregroundStyle(TUITheme.dim) }
                        if !threadId.isEmpty { Button("[open desk item]") { openDesk(threadId) }.foregroundStyle(TUITheme.accent) }
                    } else {
                        Text(entry.text).foregroundStyle(TUITheme.dim)
                    }
                    actions
                }
            default:
                VStack(alignment: .leading, spacing: 10) {
                    MessageFoldView(sender: who, markers: markers, summary: entry.summary, text: entry.text, quote: parent.map(quote), alwaysExpanded: entry.approvalAction != nil)
                    actions
                }.frame(maxWidth: .infinity, alignment: .leading).padding(12)
                    .background(TUITheme.panel).overlay(Rectangle().stroke(TUITheme.grid, lineWidth: 1))
            }
        }
        .padding(.leading, CGFloat(min(entry.depth, 3)) * 12)
        .overlay(alignment: .leading) { if entry.depth > 0 { Rectangle().fill(TUITheme.grid).frame(width: 1) } }
    }
    @ViewBuilder private var actions: some View {
        if !entry.outgoing, reply != nil || acknowledge != nil {
            HStack(spacing: 12) {
                if let reply { Button("[reply]") { reply() }.foregroundStyle(TUITheme.accent) }
                if let acknowledge, entry.receipt == "delivered" { Button("[ACK READ]") { acknowledge() }.disabled(!canAcknowledge).foregroundStyle(TUITheme.accent) }
            }.font(TUITheme.microFont)
        }
    }
    private var who: String { entry.outgoing ? "YOU" : AgentIdentity(did: agent.did, callsign: entry.label ?? agent.callsign).headline }
    // Markers never truncate: reply, time and receipt.
    private var markers: [String] {
        return [entry.isReply ? "↩" : nil, entry.date.map { shortTime($0) }, entry.receipt.uppercased()].compactMap { $0 }.filter { !$0.isEmpty }
    }
    private func quote(_ parent: ConversationEntry) -> String {
        let who = parent.outgoing ? "YOU" : AgentIdentity(did: agent.did, callsign: parent.label ?? agent.callsign).headline
        return "↳ re " + who + ": " + InboxThread.firstLine(parent.text)
    }
    private func deskLabel(_ desk: InboxThread?) -> String {
        let kind = desk?.card?.kind.uppercased() ?? "ITEM"
        let state = desk.flatMap { answerDelivery($0.id)?.rawValue } ?? (desk?.state == .sent ? "ANSWER" : desk?.state.rawValue ?? "OPEN")
        return "DESK " + kind + " / " + state.uppercased()
    }
}

struct ConversationComposer: View {
    let store: InboxStore; let peer: String; let name: String
    let target: MailItem?
    let autofocus: Bool
    var visible = true
    let clearTarget: () -> Void
    @State private var text = ""
    @State private var summary = ""
    @FocusState private var focused: Bool
    @Environment(\.scenePhase) private var scenePhase
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ThinDivider()
            if let target {
                let message = MessageText(target.text)
                HStack {
                    Text("↳ replying to: " + InboxThread.firstLine(message.text)).font(TUITheme.microFont).foregroundStyle(TUITheme.dim).lineLimit(1)
                    Spacer()
                    clearReplyButton
                }
            }
            SummaryField(summary: $summary, message: text)
            HStack(alignment: .bottom, spacing: 8) {
                TextField("", text: $text, prompt: Text("message " + name).foregroundStyle(TUITheme.dim), axis: .vertical)
                    .lineLimit(1...5).focused($focused).padding(8).background(TUITheme.panel)
                    .overlay(Rectangle().stroke(focused ? TUITheme.accent : TUITheme.grid, lineWidth: 1))
                    .accessibilityIdentifier("conversation-composer")
                Button(store.hasPendingSend ? "[RETRY]" : "[SEND]") {
                    Task {
                        if store.hasPendingSend { await store.retryPendingSend() }
                        else if let target { await store.reply(to: target, text: text, summary: summary) }
                        else { await store.send(to: peer, text: text, summary: summary) }
                        if !store.hasPendingSend, store.lastError == nil { text = ""; summary = "" }
                    }
                }.disabled(store.state != .live || store.sending || store.pendingAnswerThread != nil || store.hasPendingApproval || (!store.hasPendingSend && text.isEmpty)).foregroundStyle(TUITheme.accent).padding(.vertical, 8)
            }
            Text(store.composeNotice)
                .font(TUITheme.microFont).foregroundStyle(TUITheme.warn)
            if let error = store.lastError { Text("! " + error).font(TUITheme.microFont).foregroundStyle(TUITheme.err) }
        }.padding(8).background(TUITheme.bg)
        .task {
            // Focus after the push settles; an early focus is dropped by the transition.
            guard autofocus else { return }
            try? await Task.sleep(for: .milliseconds(450)); focused = true
        }
        .onChange(of: autofocus) { _, focus in if focus, visible { focused = true } }
        .onChange(of: visible) { _, visible in if !visible { focused = false } }
        .onChange(of: scenePhase) { _, phase in if phase != .active { text = ""; summary = "" } }
    }

    private var clearReplyButton: some View {
        Button("[x new]") { clearTarget() }.font(TUITheme.microFont).foregroundStyle(TUITheme.accent)
    }
}

// One-line summary for every send. Left empty, the body's first sentence goes out.
struct SummaryField: View {
    @Binding var summary: String
    let message: String
    var body: some View {
        let fallback = MessageText.summary(typed: "", body: message)
        TextField("", text: $summary, prompt: Text(fallback.isEmpty ? "summary (optional, one line)" : "summary: " + fallback).foregroundStyle(TUITheme.dim))
            .lineLimit(1).submitLabel(.next).font(TUITheme.microFont)
            .padding(6).background(TUITheme.panel).overlay(Rectangle().stroke(TUITheme.grid, lineWidth: 1))
            .onChange(of: summary) { _, value in
                var line = value.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\t", with: " ")
                if line.utf16.count > MessageText.summaryLimit { line = MessageText.summary(typed: line, body: "") }
                if line != value { summary = line }
            }
            .accessibilityIdentifier("summary-field").accessibilityHint("Optional. Empty sends the first sentence.")
    }
}
