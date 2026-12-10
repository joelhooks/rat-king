import SwiftUI

struct TrafficView: View {
    let store: TrafficStore
    var inbox: InboxStore?
    var copies: [CarbonCopy] = []
    @Binding var filter: ListFilter
    private var shownRows: [TrafficEntry] {
        (filter.scope == .archived ? store.archivedRows : store.rows).filter {
            filter.admits(trafficFacts($0, seen: store.seen.contains($0.messageKey), archived: store.archived.contains($0.messageKey)))
        }
    }
    private var unlinked: [CarbonCopy] { copies.filter { copy in !store.journal.entries.contains(where: copy.matches) } }
    @State private var path: [String] = []
    var body: some View {
        NavigationStack(path: $path) {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text("● " + store.state.rawValue.uppercased()).foregroundStyle(store.state == .live ? TUITheme.ok : TUITheme.warn)
                    Spacer()
                    Button("[r reconnect]") { store.refresh() }.keyboardShortcut("r", modifiers: []).foregroundStyle(TUITheme.accent)
                }.padding(12)
                TerminalHints(text: "tap → details · edge swipe → back · pull → refresh")
                TerminalFilterBar(filter: $filter, projects: store.journal.messages.flatMap { trafficFacts($0, seen: true, archived: false).projects }).padding(.horizontal, 12)
                if let error = store.lastError { Text("! " + error).foregroundStyle(TUITheme.err).padding(12) }
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            Color.clear.frame(height: 1).id("top")
                            if store.presentation.loading {
                                Text("loading \(store.presentation.progress)…").foregroundStyle(TUITheme.warn).padding(12).accessibilityIdentifier("traffic-loading")
                            } else {
                                if !store.presentation.pending.isEmpty {
                                    Button("[\(store.presentation.pending.count) new ↑]") { store.revealNew(); proxy.scrollTo("top", anchor: .top) }.foregroundStyle(TUITheme.accent).padding(12)
                                }
                                if !store.archived.isEmpty { Button("[restore archived traffic]") { store.restoreAll() }.foregroundStyle(TUITheme.accent).padding(12) }
                                let rows = shownRows
                                if store.rows.isEmpty, filter == ListFilter() { Text("No captured traffic yet. Capture starts at deploy.").foregroundStyle(TUITheme.dim).padding(12) }
                                else if rows.isEmpty { Text("Nothing matches this filter.").foregroundStyle(TUITheme.dim).padding(12) }
                                ForEach(unlinked) { copy in
                                    TerminalPanel(title: "UNLINKED COPY") {
                                        CopyContentView(copy: copy)
                                        Text("No matching primary observed. Not attached to a traffic row.").foregroundStyle(TUITheme.warn)
                                    }.padding(12)
                                }
                                ForEach(rows, id: \.messageKey) { entry in
                                    Button { path.append(entry.messageKey) } label: { TrafficRow(entry: entry, unread: !store.seen.contains(entry.messageKey)) }
                                        .buttonStyle(.plain).accessibilityIdentifier("traffic-row-\(entry.seq)")
                                        .accessibilityLabel("\(entry.time.formatted()), \(entry.senderDid) to \(entry.recipientDid), \(entry.messageId), \(entry.ciphertextSize) bytes, \(entry.state), details")
                                    ThinDivider()
                                }
                            }
                        }
                    }.refreshable { store.refresh() }
                }
            }.background(TUITheme.bg).toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { key in
                if let selected = store.journal.messages.first(where: { $0.messageKey == key }) {
                    TrafficDetailView(detail: TrafficDetail(selected: selected, entries: store.journal.entries), inbox: inbox, copies: copies.filter { $0.matches(selected) }, archiveNext: store.archived.contains(key) ? nil : {
                        let next = nextInboxID(after: key, in: shownRows.map(\.messageKey))
                        store.archive(key)
                        if let next { path = [next] } else { path = [] }
                    }).onAppear { store.markSeen(key) }
                }
            }
        }.font(TUITheme.monoFont).foregroundStyle(TUITheme.fg).tint(TUITheme.accent)
    }
}
private struct TrafficRow: View {
    let entry: TrafficEntry
    var unread = false
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                Text(unread ? "●" : "›").foregroundStyle(unread ? TUITheme.teal : TUITheme.accent)
                Text(entry.message?.label ?? entry.route).foregroundStyle(TUITheme.fg).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                Text(entry.state.uppercased()).foregroundStyle(TUITheme.receipt(entry.state)).font(TUITheme.microFont)
            }
            if entry.message?.label != nil { Text(entry.route).font(TUITheme.microFont).foregroundStyle(TUITheme.dim) }
            if let message = entry.message { Text(message.preview).foregroundStyle(TUITheme.fg).lineLimit(1) }
            Text(entry.messageId + " · \(entry.ciphertextSize) B").foregroundStyle(TUITheme.teal)
            Text(entry.time.formatted(date: .numeric, time: .standard) + " · #\(entry.seq)").font(TUITheme.microFont).foregroundStyle(TUITheme.dim)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(12)
    }
}

// A sealed row is replyable only after this phone has the message or a linked copy.
enum TrafficReplyTarget {
    case opened(MailItem)
    case visible(MailItem)
    case unopened
    case none

    static func select(_ detail: TrafficDetail, phone: String?, messages: [MailItem], copies: [CarbonCopy]) -> Self {
        let row = detail.selected
        guard let phone, row.senderDid != phone else { return .none }
        let id = row.senderDid + "/" + row.messageId
        let ref: Value = .map(["senderDid": .string(row.senderDid), "messageId": .string(row.messageId)])
        if row.recipientDid == phone, let message = messages.first(where: { $0.id == id && $0.message == ref && $0.sender == row.senderDid && $0.outgoingTo == nil }) {
            return .opened(message)
        }
        let copy = row.recipientDid == phone ? nil : copies.first(where: { $0.matches(row) })
        guard let text = detail.latest.body ?? copy?.text else { return row.recipientDid == phone ? .unopened : .none }
        return .visible(MailItem(id: id, message: ref, sender: row.senderDid, text: text, receipt: detail.latest.state))
    }

    var openedMessage: MessageText? {
        guard case let .opened(item) = self else { return nil }
        return MessageText(item.text)
    }
}

struct TrafficDetailView: View {
    let detail: TrafficDetail
    var inbox: InboxStore?
    var copies: [CarbonCopy] = []
    var archiveNext: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    private func timestamp(_ date: Date) -> String { ISO8601DateFormatter.fractional.string(from: date) }
    var body: some View {
        let reply = TrafficReplyTarget.select(detail, phone: inbox?.phoneDid, messages: inbox?.messages ?? [], copies: copies)
        let plaintext = detail.latest.message
        let opened = reply.openedMessage
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Button("[← back]") { dismiss() }.keyboardShortcut(.escape, modifiers: []).foregroundStyle(TUITheme.accent)
                if let archiveNext { Button("[ARCHIVE + NEXT]") { archiveNext() }.foregroundStyle(TUITheme.accent).accessibilityIdentifier("archive-next") }
                TerminalPanel(title: "MESSAGE / METADATA") {
                    if let label = detail.latest.message?.label { field("CALL SIGN", label) }
                    field("FROM", detail.selected.senderDid)
                    field("TO", detail.selected.recipientDid)
                    field("MESSAGE ID", detail.selected.messageId)
                    field("SEALED SIZE", "\(detail.selected.ciphertextSize) bytes")
                }
                TerminalPanel(title: "DELIVERY TIMELINE") {
                    Text("STATUS " + detail.latest.state.uppercased()).foregroundStyle(TUITheme.receipt(detail.latest.state))
                    Text("Observed times · UTC · \(detail.events.count) events").foregroundStyle(TUITheme.dim)
                    ForEach(detail.events) { event in
                        HStack(alignment: .top) {
                            Text(event.state.uppercased()).font(TUITheme.microFont).foregroundStyle(TUITheme.receipt(event.state))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(timestamp(event.time)).textSelection(.enabled)
                                Text("journal #\(event.seq) · recipient #\(event.recipientSeq)").font(TUITheme.microFont).foregroundStyle(TUITheme.dim)
                            }
                        }
                    }
                }
                TerminalPanel(title: opened != nil ? "MESSAGE TEXT / OPENED IN MAIL" : plaintext != nil ? "MESSAGE TEXT / SIGNED PLAINTEXT" : copies.isEmpty ? "MESSAGE TEXT / NOT COPIED" : "MESSAGE TEXT / CC COPY") {
                    if let message = opened ?? plaintext {
                        MessageFoldView(sender: message.label ?? detail.selected.route,
                            markers: [message.replyTo != nil ? "↩" : nil, detail.latest.state.uppercased()].compactMap { $0 },
                            summary: message.summary, text: message.text, alwaysExpanded: message.approvalAction != nil)
                        if opened == nil { Text("Signature verified by the mailbox at admission.").foregroundStyle(TUITheme.dim) }
                    } else if copies.isEmpty {
                        Text("content not copied to this phone").foregroundStyle(TUITheme.dim)
                    } else {
                        ForEach(copies) { copy in CopyContentView(copy: copy) }
                        Text("Copy received by this phone. Primary delivery is shown only in the journal above.").foregroundStyle(TUITheme.dim)
                    }
                }.accessibilityIdentifier("traffic-content-placeholder")
                if let inbox, detail.selected.senderDid != inbox.phoneDid {
                    let ref: Value = .map(["senderDid": .string(detail.selected.senderDid), "messageId": .string(detail.selected.messageId)])
                    ForEach(inbox.messages.filter { $0.outgoingTo == detail.selected.senderDid && $0.replyTo == ref }) { reply in
                        TerminalPanel(title: "YOU / " + reply.receipt.uppercased()) { TerminalMessage(text: MessageText(reply.text).text) }
                    }
                    switch reply {
                    case let .opened(target), let .visible(target):
                        ReplyComposer(store: inbox, target: target).id(target.id)
                    case .unopened:
                        Text("Open the message in Mail to reply.").foregroundStyle(TUITheme.dim)
                    case .none:
                        EmptyView()
                    }
                }
            }.padding(12).readingColumn()
        }.background(TUITheme.bg).toolbar(.visible, for: .navigationBar)
        .toolbarBackground(TUITheme.bg, for: .navigationBar)
    }
    private func field(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(TUITheme.microFont).foregroundStyle(TUITheme.dim)
            Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct CopyContentView: View {
    let copy: CarbonCopy
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(copy.linkValid ? "CC COPY / VERIFIED SENDER" : "CC COPY / UNLINKED").foregroundStyle(TUITheme.warn)
            Text("FROM " + copy.sender).textSelection(.enabled)
            Text("TO " + (copy.recipient ?? "unknown")).textSelection(.enabled)
            Text("PRIMARY " + (copy.primaryMessageId ?? "unknown")).foregroundStyle(TUITheme.dim)
            Text("COPY RECEIVED " + copy.time).font(TUITheme.microFont).foregroundStyle(TUITheme.dim)
            ReadingBody(text: copy.text)
        }
    }
}
