import SwiftUI

// Approval never shares the auto-targeted chat editor. A review owns one immutable
// MailItem from before typing begins; arrival of another ask can't change it.
struct ApprovalReplyTarget: Identifiable {
    let mail: MailItem
    let action: String
    var id: String { mail.id }

    init?(_ mail: MailItem) {
        guard mail.outgoingTo == nil, let action = MessageText(mail.text).approvalAction else { return nil }
        self.mail = mail; self.action = action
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
    @FocusState private var typing: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let retry = store.canRetryApproval(target)
        Group {
            if reviewing || retry {
                // Only this fitting, non-scrolling group can transmit. If the
                // action and controls can't all fit, there is no send button.
                ViewThatFits(in: .vertical) {
                    VStack(alignment: .leading, spacing: 12) {
                        action
                        Text(verbatim: "Reply: yes").font(.body)
                        Text("Signed plaintext").font(.footnote).foregroundStyle(TUITheme.dim)
                        if let error = store.lastError { Text(error).font(.footnote).lineLimit(2) }
                        Button(retry ? "Retry signed yes" : "Sign and send yes") {
                            guard reply == "yes" || retry else { return }
                            Task {
                                await store.sendApproval(target, retry: retry)
                                if !store.hasPendingSend, store.lastError == nil { dismiss() }
                            }
                        }
                        .accessibilityIdentifier("send-approval-yes")
                        .disabled(store.state != .live || store.sending || (store.hasPendingSend && !retry))
                        Button("Cancel", role: .cancel) { dismiss() }
                    }.fixedSize(horizontal: false, vertical: true)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            Button("Cancel", role: .cancel) { dismiss() }
                            Text("The full action and send button don’t fit together. Rotate the phone or change the text size to send.")
                                .accessibilityIdentifier("approval-layout-blocked")
                            action
                        }
                    }
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Button("Cancel", role: .cancel) { dismiss() }
                        action
                        TextField("Type yes to continue", text: $reply)
                            .textFieldStyle(.roundedBorder).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .focused($typing).submitLabel(.continue).onSubmit(beginReview)
                            .accessibilityIdentifier("approval-reply-input")
                        Button("Review signed reply", action: beginReview)
                            .disabled(reply != "yes").accessibilityIdentifier("review-approval-reply")
                    }
                }.scrollDismissesKeyboard(.interactively)
            }
        }
        .font(.body).foregroundStyle(TUITheme.fg).tint(TUITheme.accent).padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TUITheme.bg)
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { reply = ""; reviewing = false; typing = false }
        }
    }

    private func beginReview() {
        guard reply == "yes" else { return }
        typing = false; reviewing = true
    }

    private var action: some View {
        Text(verbatim: target.action).font(.body).lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("exact-approval-action")
    }
}
