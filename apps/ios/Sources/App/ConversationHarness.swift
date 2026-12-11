#if DEBUG
import SwiftUI

// Launch-only UI proof with invented peers and mail. No identity, mailbox or saved data.
private let phone = "did:web:phone.example.invalid"
private let alpha = "did:web:sample-project.alpha.pi.ratking-fleet.invalid"
private let gamma = "did:web:other-project.gamma.pi.ratking-fleet.invalid"
private let desk = "did:web:sample-project.desk.pi.ratking-fleet.invalid"
struct ConversationHarness: View {
    var timeline = false
    @State private var narrow = false
    @State private var store = InboxStore(preview: phone, peers: [alpha, gamma], messages: [
        MailItem(id: alpha + "/3m5abcde23456", message: .map(["senderDid": .string(alpha), "messageId": .string("3m5abcde23456")]), sender: alpha,
            text: #"{"body":"Read https://example.invalid/chat","from":"sample-project/alpha","label":"Sample Alpha"}"#, receipt: "delivered"),
        MailItem(id: phone + "/3m5abcde23457", message: .map(["senderDid": .string(phone), "messageId": .string("3m5abcde23457")]), sender: phone,
            text: "Synthetic reply", receipt: "accepted", replyTo: .map(["senderDid": .string(alpha), "messageId": .string("3m5abcde23456")]), outgoingTo: alpha),
        MailItem(id: desk + "/3m5abcde23458", message: .map(["senderDid": .string(desk), "messageId": .string("3m5abcde23458")]), sender: desk,
            text: #"{"$type":"sh.mschf.ratking.desk.item","project":"sample-project","itemId":"review","kind":"decision","createdAt":"2025-11-09T00:00:00Z","title":"Review synthetic release","why":"Choose what to do with this sample candidate.","body":"The simulated candidate passed its checks. This is sample data only. Keep the first device on the old build, install the new build on a second device, then compare the visible version in Identity. Do not change the mailbox. Use https://example.invalid/review for the invented receipt.","choices":[{"key":"release","label":"Release choice","suggest":"hold","options":[{"id":"hold","label":"Hold candidate","outcome":"No release changes."},{"id":"accept","label":"Accept candidate","outcome":"Candidate moves to review."}]}],"refs":[]}"#,
            receipt: "delivered"),
    ])
    @State private var filters = ListFilters()
    @State private var openedLink: URL?
    var body: some View {
        Group {
            if timeline {
                VStack(spacing: 0) {
                    Button(narrow ? "Use available width" : "Use compact width") { narrow.toggle() }
                        .accessibilityIdentifier("timeline-test-width")
                    TimelineView(store: store).frame(maxWidth: narrow ? 390 : .infinity)
                }
            } else { ConversationsView(store: store, filters: filters) }
        }
            .font(TUITheme.monoFont).foregroundStyle(TUITheme.fg).background(TUITheme.bg)
            .environment(\.openURL, OpenURLAction { url in openedLink = url; return .handled })
            .overlay(alignment: .bottom) {
                if let openedLink {
                    Text(openedLink.absoluteString).accessibilityIdentifier("opened-message-link")
                }
            }
    }
}

struct ApprovalConversationHarness: View {
    private static let ordinary = ApprovalPreviewFixture.mail(id: "3m5abcde23454",
        text: #"{"body":"Is this test running?","from":"sample-sender","label":"Sample Desk"}"#)
    private static let followUp = ApprovalPreviewFixture.mail(id: "3m5abcde23455", text: "Ordinary follow-up")
    @State private var store = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [ApprovalPreviewFixture.sender],
        messages: [ApprovalConversationHarness.ordinary], live: !ProcessInfo.processInfo.arguments.contains("--approval-offline"),
        savedSend: ProcessInfo.processInfo.arguments.contains("--approval-other-pending") ? ApprovalPreviewFixture.savedApproval : nil)

    var body: some View {
        let arguments = ProcessInfo.processInfo.arguments
        NavigationStack {
            VStack(spacing: 0) {
                if arguments.contains("--approval-mail-test"), let thread = store.threads.first {
                    DeskThreadView(store: store, threadId: thread.id, archiveNext: {})
                } else {
                    ConversationView(store: store, peer: ApprovalPreviewFixture.sender, autofocus: false, openDesk: { _ in })
                        .toolbar {
                            ToolbarItemGroup(placement: .topBarTrailing) {
                                Button("Follow-up") { store.replaceBenchmarkMessages([Self.ordinary, Self.followUp]) }
                                    .accessibilityIdentifier("deliver-ordinary-followup")
                                Button("Approval") { store.replaceBenchmarkMessages([Self.ordinary, Self.followUp, ApprovalPreviewFixture.mail()]) }
                                    .accessibilityIdentifier("deliver-approval-ask")
                            }
                        }
                }
            }
        }.tint(TUITheme.accent).background(TUITheme.bg)
            .environment(\.dynamicTypeSize, arguments.contains("--approval-ax5") ? .accessibility5 : .large)
            .onAppear {
                if arguments.contains("--approval-oversize") {
                    let action = String(repeating: "Invented no-send layout fixture. ", count: 16) + "End."
                    store.replaceBenchmarkMessages([ApprovalPreviewFixture.mail(text: ApprovalPreviewFixture.makeWire(action: action))])
                } else if arguments.contains("--approval-other-pending") {
                    store.replaceBenchmarkMessages([Self.ordinary, ApprovalPreviewFixture.mail(), ApprovalPreviewFixture.nextAsk])
                } else if arguments.contains("--approval-mail-test") || arguments.contains("--approval-ready") {
                    store.replaceBenchmarkMessages([Self.ordinary, ApprovalPreviewFixture.mail()])
                }
            }
    }
}
#endif
