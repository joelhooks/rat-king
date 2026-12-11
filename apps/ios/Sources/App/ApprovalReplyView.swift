import SwiftUI
import UIKit

// Approval never shares the auto-targeted chat editor. A review owns one immutable
// MailItem from before typing begins; arrival of another ask can't change it.
struct ApprovalReplyTarget: Identifiable {
    let mail: MailItem
    let action: String
    let expiresAt: Date?
    var id: String { mail.id }

    init?(_ mail: MailItem) {
        let message = MessageText(mail.text)
        guard mail.outgoingTo == nil, let action = message.approvalAction else { return nil }
        self.mail = mail; self.action = action
        // Display only: a missing date does not change ask detection or authority.
        let lines = message.text.split(separator: "\n", omittingEmptySubsequences: false)
        let expiry = lines.dropFirst(3).first.map { String($0.dropFirst("Expires: ".count)) } ?? ""
        expiresAt = ISO8601DateFormatter.fractional.date(from: expiry) ?? ISO8601DateFormatter().date(from: expiry)
    }
}

struct ApprovalReplyButton: View {
    let store: InboxStore
    let target: ApprovalReplyTarget
    @State private var review: ApprovalReplyTarget?
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        Button("Review approval ask") { review = target }
            .foregroundStyle(TUITheme.accent).accessibilityIdentifier("review-approval-ask")
            .fullScreenCover(item: $review) { ApprovalReplyView(store: store, target: $0).environment(\.dynamicTypeSize, textSize) }
    }
}

private struct ApprovalReplyView: View {
    let store: InboxStore
    let target: ApprovalReplyTarget
    @State private var reply = ""
    @State private var reviewing = false
    @State private var sendFailure: String?
    @FocusState private var typing: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let retry = store.canRetryApproval(target)
        let blocked = store.approvalSendBlock(target, retry: retry)
        let notice = blocked ?? sendFailure
        Group {
            if reviewing || retry {
                // Only this fitting, non-scrolling group can transmit. If the
                // action and controls can't all fit, there is no send button.
                ViewThatFits(in: .vertical) {
                    VStack(alignment: .leading, spacing: 8) {
                        contextLines
                        action
                        Text("Reply: yes (plaintext)").font(.footnote).foregroundStyle(TUITheme.dim)
                        if let notice { sendNotice(notice) }
                        Button(retry ? "Retry signed yes" : "Sign and send yes") {
                            guard reply == "yes" || retry else { return }
                            Task {
                                sendFailure = nil
                                switch await store.sendApproval(target, retry: retry) {
                                case .confirmed: dismiss()
                                case let .refused(reason): sendFailure = reason
                                case .notConfirmed: sendFailure = store.lastError ?? "Reply not confirmed. Check the connection and try again."
                                }
                            }
                        }
                        .accessibilityIdentifier("send-approval-yes")
                        .disabled(blocked != nil)
                        Button("Cancel", role: .cancel) { dismiss() }
                    }.fixedSize(horizontal: false, vertical: true)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            Button("Cancel", role: .cancel) { dismiss() }
                            Text("Make text smaller to approve. The full action must fit beside Send.")
                                .accessibilityIdentifier("approval-layout-blocked")
                            if let notice { sendNotice(notice) }
                            contextLines
                            action
                        }
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    // Keep the field at the top outside the scroller, even if
                    // the action wraps past the keyboard's remaining viewport.
                    TextField("Type yes", text: $reply)
                        .textFieldStyle(.roundedBorder).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .focused($typing).submitLabel(.continue).onSubmit(beginReview)
                        .fixedSize(horizontal: false, vertical: true).layoutPriority(1)
                        .accessibilityIdentifier("approval-reply-input")
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            Button("Review reply", action: beginReview)
                                .disabled(reply != "yes").accessibilityIdentifier("review-approval-reply")
                            Button("Cancel", role: .cancel) { dismiss() }
                            action
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }.scrollDismissesKeyboard(.interactively)
                }
            }
        }
        .font(.body).foregroundStyle(TUITheme.fg).tint(TUITheme.accent).padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TUITheme.bg)
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { reply = ""; reviewing = false; typing = false; sendFailure = nil }
        }
        #if DEBUG
        .safeAreaInset(edge: .top, spacing: 0) {
            if reviewing, ProcessInfo.processInfo.arguments.contains("--approval-arrival-test") {
                Button("Deliver another ask") { ApprovalPreviewFixture.deliverNext(to: store) }
                    .accessibilityIdentifier("approval-test-deliver-next")
            }
        }
        #endif
    }

    private var contextLines: some View {
        let sender = AgentIdentity(did: target.mail.sender, callsign: store.callsignsBySender[target.mail.sender]).headline
        return VStack(alignment: .leading, spacing: 2) {
            Text("Asked by \(sender)").accessibilityIdentifier("approval-review-sender")
            if let expiresAt = target.expiresAt {
                Text("Expires \(expiresAt.formatted(.dateTime.month(.abbreviated).day().hour().minute()))")
                    .accessibilityIdentifier("approval-review-expiry")
            } else {
                Text("Expiry unknown").accessibilityIdentifier("approval-review-expiry")
            }
        }.font(.caption2).lineLimit(1).foregroundStyle(TUITheme.dim)
    }

    private func sendNotice(_ text: String) -> some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(TUITheme.warn)
            .accessibilityIdentifier("approval-send-notice")
    }

    private func beginReview() {
        guard reply == "yes" else { return }
        typing = false; reviewing = true
    }

    private var action: some View { ExactApprovalAction(text: target.action) }
}

// Use character wrapping: at AX5, UILabel word wrapping can insert a visible
// hyphen inside a URL even with paragraph hyphenation disabled.
struct ExactApprovalAction: UIViewRepresentable {
    let text: String
    @Environment(\.dynamicTypeSize) private var textSize

    func makeUIView(context: Context) -> UILabel { UILabel() }

    func updateUIView(_ label: UILabel, context: Context) {
        apply(to: label, category: UIContentSizeCategory(textSize))
    }

    func apply(to label: UILabel, category: UIContentSizeCategory) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byCharWrapping
        paragraph.lineBreakStrategy = []
        paragraph.usesDefaultHyphenation = false
        paragraph.hyphenationFactor = 0
        let font = UIFont.preferredFont(forTextStyle: .body,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: category))
        label.numberOfLines = 0
        label.lineBreakMode = paragraph.lineBreakMode
        label.lineBreakStrategy = paragraph.lineBreakStrategy
        label.attributedText = NSAttributedString(string: text, attributes: [
            .font: font, .foregroundColor: UIColor(TUITheme.fg), .paragraphStyle: paragraph,
        ])
        label.accessibilityLabel = text
        label.accessibilityIdentifier = "exact-approval-action"
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView label: UILabel, context: Context) -> CGSize? {
        // Measure all lines, not just the height offered by ViewThatFits.
        let unbounded = CGFloat.greatestFiniteMagnitude
        return label.sizeThatFits(CGSize(width: proposal.width ?? unbounded, height: unbounded))
    }
}
