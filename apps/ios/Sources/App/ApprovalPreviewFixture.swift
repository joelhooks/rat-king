#if DEBUG
import Foundation

// Synthetic, launch-only data. All peers and action text are invented.
enum ApprovalPreviewFixture {
    static let phone = "did:web:phone.example.invalid"
    static let sender = "did:web:sample-sender.example.invalid"
    static let id = "3m5abcde23456"
    static let action = "Refund **A_B** $49 https://example.invalid/proof"
    static let nextAction = "Hold the sample refund"
    private static let details = "\n\nReply to this message with exactly: yes\nExpires: 2026-01-01T12:15:00.000Z\nT3 message: sample-turn\nT3 thread: sample-thread\nSHA-256: \(String(repeating: "a", count: 64))"
    static let body = action + details
    static let wire = makeWire(action: action)
    static func makeWire(action: String) -> String {
        let fields = ["body": action + details, "from": "sample-sender", "kind": "ask", "summary": action]
        return (try? JSONSerialization.data(withJSONObject: fields)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
    static var nextAsk: MailItem { mail(id: "3m5abcde23457", text: makeWire(action: nextAction)) }
    static var savedApproval: Value {
        .map(["approvalAction": .string(action), "reply": .map([
            "replyTo": mail().message, "outgoingTo": .string(sender),
        ])])
    }
    @MainActor static func deliverNext(to store: InboxStore) {
        guard store.phoneDid == phone, store.messages.allSatisfy({ $0.id != nextAsk.id }) else { return }
        store.replaceBenchmarkMessages(store.messages + [nextAsk])
    }
    static func mail(sender: String = ApprovalPreviewFixture.sender, id: String = ApprovalPreviewFixture.id, text: String = ApprovalPreviewFixture.wire) -> MailItem {
        MailItem(id: sender + "/" + id, message: .map(["senderDid": .string(sender), "messageId": .string(id)]), sender: sender,
            text: text, receipt: "delivered")
    }
}
#endif
