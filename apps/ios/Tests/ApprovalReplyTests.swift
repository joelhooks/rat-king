#if DEBUG
import UIKit
import XCTest
@testable import RatKing

final class ApprovalReplyTests: XCTestCase {
    @MainActor func testApprovalLabelWrapsAtAX5WithoutDiscretionaryHyphens() throws {
        let action = ApprovalPreviewFixture.action
        let label = UILabel()
        ExactApprovalAction(text: action).apply(to: label, category: .accessibilityExtraExtraExtraLarge)
        let rendered = try XCTUnwrap(label.attributedText)
        XCTAssertEqual(Array(rendered.string.utf8), Array(action.utf8))
        let paragraph = try XCTUnwrap(rendered.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        XCTAssertFalse(paragraph.usesDefaultHyphenation)
        XCTAssertEqual(paragraph.hyphenationFactor, 0)
        XCTAssertEqual(paragraph.lineBreakStrategy, [])
        XCTAssertEqual(paragraph.lineBreakMode, .byWordWrapping)
        XCTAssertEqual(label.numberOfLines, 0)
        let font = try XCTUnwrap(rendered.attribute(.font, at: 0, effectiveRange: nil) as? UIFont)
        XCTAssertGreaterThan(font.pointSize, UIFont.preferredFont(forTextStyle: .body,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: .large)).pointSize)
        XCTAssertGreaterThan(label.sizeThatFits(CGSize(width: 288, height: CGFloat.greatestFiniteMagnitude)).height, font.lineHeight)
    }

    func testAskShapeKeepsThe48UnitActionAndRejectsEachBrokenLine() throws {
        let action = ApprovalPreviewFixture.action
        let body = ApprovalPreviewFixture.body
        let expected = MessageText(ApprovalPreviewFixture.wire)
        XCTAssertEqual(action.utf16.count, 48)
        XCTAssertEqual(Array(expected.approvalAction?.utf8 ?? "".utf8), Array(action.utf8))
        XCTAssertEqual(expected.text, body)
        for index in 0..<7 {
            var lines = body.components(separatedBy: "\n")
            lines[index] = "not the approval line"
            let fields = ["from": "sample-sender", "kind": "ask", "summary": action, "body": lines.joined(separator: "\n")]
            let wire = String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self)
            XCTAssertNil(MessageText(wire).approvalAction, "line \(index)")
        }
    }

    func testMailAndPlaintextTrafficProjectTheActionButOrdinaryAndSealedDoNot() throws {
        let mail = ApprovalPreviewFixture.mail()
        let ordinary = ApprovalPreviewFixture.mail(id: "3m5abcde23455", text: "Ordinary question")
        let rows = [
            try traffic(id: "3m5abcde23457", body: ApprovalPreviewFixture.wire),
            try traffic(id: "3m5abcde2345a"),
        ]
        let threads = try inboxThreads([ordinary, mail], preferences: [:])
        let conversation = try XCTUnwrap(conversationList(phone: ApprovalPreviewFixture.phone,
            messages: [ordinary, mail], threads: threads, traffic: rows).first)
        let byId = Dictionary(uniqueKeysWithValues: conversation.entries.map { ($0.id, $0) })
        XCTAssertEqual(byId[mail.id]?.approvalAction, ApprovalPreviewFixture.action)
        XCTAssertNil(try XCTUnwrap(byId[ordinary.id]).approvalAction)
        let plaintext = try XCTUnwrap(conversation.entries.first { $0.messageId == rows[0].messageId })
        XCTAssertEqual(plaintext.approvalAction, ApprovalPreviewFixture.action)
        let sealed = try XCTUnwrap(conversation.entries.first { $0.messageId == rows[1].messageId })
        XCTAssertNil(sealed.approvalAction)
        XCTAssertEqual(try XCTUnwrap(threads.first).approvalLines, [1])
    }

    func testTrafficReplyRequiresOpenedMailPlaintextOrLinkedCopy() throws {
        let phone = ApprovalPreviewFixture.phone
        let mail = ApprovalPreviewFixture.mail()
        let row = try traffic(id: ApprovalPreviewFixture.id)
        let sealed = TrafficDetail(selected: row, entries: [row])
        let wrongMail = ApprovalPreviewFixture.mail(id: "3m5abcde23457")
        guard case .unopened = TrafficReplyTarget.select(sealed, phone: phone, messages: [wrongMail], copies: []) else {
            return XCTFail("an unread sealed row must not offer reply")
        }
        let opened = TrafficReplyTarget.select(sealed, phone: phone, messages: [mail], copies: [])
        XCTAssertEqual(opened.openedMessage?.approvalAction, ApprovalPreviewFixture.action)
        guard case let .opened(openedMail) = opened else { return XCTFail("expected opened Mail target") }
        XCTAssertEqual(openedMail.message, mail.message)

        let plain = row.withBody(mail.text)
        guard case let .visible(plaintext) = TrafficReplyTarget.select(TrafficDetail(selected: plain, entries: [plain]), phone: phone, messages: [], copies: []) else {
            return XCTFail("plaintext should be replyable")
        }
        XCTAssertEqual(plaintext.text, mail.text)
        XCTAssertEqual(plaintext.message, mail.message)

        let elsewhere = "did:web:other.example.invalid"
        let other = try traffic(id: row.messageId, recipient: elsewhere)
        let detail = TrafficDetail(selected: other, entries: [other])
        guard case .none = TrafficReplyTarget.select(detail, phone: phone, messages: [mail], copies: []) else {
            return XCTFail("uncopied agent-to-agent sealed mail must not offer a blind reply")
        }
        let body = Value.map(["$type": .string(CarbonCopy.marker), "body": .string(mail.text),
            "primary": .map(["messageId": .string(row.messageId), "senderDid": .string(row.senderDid), "recipientDid": .string(elsewhere)])])
        let payload = Value.map(["body": .bytes(try body.jsonData()), "replyTo": mail.message,
            "aad": .map(["senderDid": .string(row.senderDid), "messageId": .string("3m5abcde2345b"), "recipientDid": .string(phone)])])
        let copy = try XCTUnwrap(CarbonCopy.decode(payload, time: "2026-01-01T12:00:00.000Z", receipt: "acked"))
        guard case let .visible(copied) = TrafficReplyTarget.select(detail, phone: phone, messages: [], copies: [copy]) else {
            return XCTFail("a linked copy should be replyable")
        }
        XCTAssertEqual(copied.text, mail.text)
        XCTAssertEqual(copied.message, mail.message)
        guard case .unopened = TrafficReplyTarget.select(sealed, phone: phone, messages: [], copies: [copy]) else {
            return XCTFail("a copy for a different recipient must not open the sealed primary")
        }
    }

    @MainActor func testAnApprovalRetryIsBoundToTheSavedReplyAndAction() throws {
        let original = ApprovalPreviewFixture.mail()
        let exact = try XCTUnwrap(ApprovalReplyTarget(original))
        let saved: Value = .map(["approvalAction": .string(exact.action), "reply": .map([
            "replyTo": original.message, "outgoingTo": .string(original.sender),
        ])])
        let store = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [], messages: [original], savedSend: saved)
        XCTAssertTrue(store.hasPendingApproval)
        XCTAssertTrue(store.canRetryApproval(exact))
        let changed = [
            ApprovalPreviewFixture.mail(id: "3m5abcde23457"),
            ApprovalPreviewFixture.mail(sender: "did:web:other.example.invalid"),
            ApprovalPreviewFixture.mail(text: ApprovalPreviewFixture.makeWire(action: "Refund **A_B** $50 https://example.invalid/proof")),
        ]
        for item in changed {
            XCTAssertFalse(store.canRetryApproval(try XCTUnwrap(ApprovalReplyTarget(item))))
        }
    }

    func testReviewReadsExpiryWithoutChangingAskDetection() throws {
        let fixture = ApprovalPreviewFixture.mail()
        let target = try XCTUnwrap(ApprovalReplyTarget(fixture))
        XCTAssertEqual(try XCTUnwrap(target.expiresAt).timeIntervalSince1970, 1_767_269_700)
        let malformed = ApprovalPreviewFixture.mail(text: fixture.text.replacingOccurrences(of: "2026-01-01T12:15:00.000Z", with: "not-a-date"))
        XCTAssertNil(try XCTUnwrap(ApprovalReplyTarget(malformed)).expiresAt)
    }

    @MainActor func testOrdinaryPathsRefuseApprovalReplyAndRetry() async throws {
        let original = ApprovalPreviewFixture.mail()
        let store = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [], messages: [original], live: true)
        let reply = await store.reply(to: original, text: "yes")
        XCTAssertEqual(reply, .refused("Open the approval ask to review your reply."))

        let pending = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [], messages: [original], live: true,
            savedSend: ApprovalPreviewFixture.savedApproval)
        let retry = await pending.retryPendingSend()
        XCTAssertEqual(retry, .refused("A signed reply is saved. Open the original approval ask to retry."))
        XCTAssertTrue(pending.hasPendingApproval)
    }

    @MainActor func testReviewSendReportsRefusalAndDoesNotClaimAReceipt() async throws {
        let first = ApprovalPreviewFixture.mail(), next = ApprovalPreviewFixture.nextAsk
        let target = try XCTUnwrap(ApprovalReplyTarget(next))
        let offline = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [], messages: [first, next])
        let offlineResult = await offline.sendApproval(target, retry: false)
        XCTAssertEqual(offlineResult, .refused("Phone is not connected."))

        let pending = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [], messages: [first, next], live: true,
            savedSend: ApprovalPreviewFixture.savedApproval)
        let pendingResult = await pending.sendApproval(target, retry: false)
        XCTAssertEqual(pendingResult, .refused("A signed reply is saved. Open the original approval ask to retry."))
        let wrongRetry = await pending.sendApproval(target, retry: true)
        XCTAssertEqual(wrongRetry, pendingResult)

        let noTransport = InboxStore(preview: ApprovalPreviewFixture.phone, peers: [], messages: [next], live: true)
        let unconfirmed = await noTransport.sendApproval(target, retry: false)
        XCTAssertEqual(unconfirmed, .notConfirmed)
        XCTAssertNil(noTransport.lastSend)
    }

    private func traffic(id: String, recipient: String = ApprovalPreviewFixture.phone, body: String? = nil) throws -> TrafficEntry {
        var fields: [String: Value] = ["seq": .int(1), "recipientSeq": .int(1), "time": .string("2026-01-01T12:00:00.000Z"),
            "senderDid": .string(ApprovalPreviewFixture.sender), "recipientDid": .string(recipient), "messageId": .string(id),
            "ciphertextSize": .int(1024), "state": .string("delivered")]
        if let body { fields["body"] = .string(body) }
        return try TrafficEntry(.map(fields))
    }
}
#endif
