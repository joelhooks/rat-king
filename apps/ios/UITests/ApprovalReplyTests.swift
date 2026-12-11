import XCTest

final class ApprovalReplyTests: XCTestCase {
    private let action = "Refund **A_B** $49 https://example.invalid/proof"
    private let digestLine = "SHA-256: " + String(repeating: "a", count: 64)

    @MainActor func testAnIncomingApprovalCannotInheritATypedYes() {
        let app = launch(["--approval-conversation-test"])
        let composer = app.descendants(matching: .any).matching(identifier: "conversation-composer").firstMatch
        let ordinarySend = app.buttons["[SEND]"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap(); composer.typeText("yes")
        XCTAssertTrue(ordinarySend.isEnabled)

        // First prove a normal auto-target change clears the ordinary draft.
        app.buttons["deliver-ordinary-followup"].tap()
        XCTAssertNotEqual(composer.value as? String, "yes")
        XCTAssertFalse(ordinarySend.isEnabled)
        composer.tap(); composer.typeText("yes")
        XCTAssertTrue(ordinarySend.isEnabled)

        // The real ConversationView recomputes its target while the draft contains yes.
        app.buttons["deliver-approval-ask"].tap()
        let open = app.buttons["review-approval-ask"]
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        XCTAssertFalse(ordinarySend.exists)
        XCTAssertFalse(app.buttons["send-approval-yes"].exists)
        assertUnfolded(app)
        open.tap()
        let input = app.textFields["approval-reply-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertNotEqual(input.value as? String, "yes")
        XCTAssertFalse(app.buttons["review-approval-reply"].isEnabled)
        XCTAssertFalse(app.buttons["send-approval-yes"].exists)
    }

    @MainActor func testMailAndOpenedTrafficShowTheUnfoldedAskAndShareTheExactReview() {
        for (args, name) in [
            (["--approval-conversation-test", "--approval-mail-test"], "mail-approval"),
            (["--traffic-preview-test", "--traffic-approval-test", "--traffic-approval-opened"], "opened-traffic-approval"),
        ] {
            let app = launch(args)
            if args.contains("--traffic-preview-test") {
                openTraffic(app)
                XCTAssertFalse(app.staticTexts["content not copied to this phone"].exists)
            }
            assertUnfolded(app)
            let open = app.buttons["review-approval-ask"]
            scrollUntilHittable(open, in: app)
            open.tap()
            typeYesAndReview(app)
            assertSendAndActionFit(app)
            capture(app, name)
            app.terminate()
        }
    }

    @MainActor func testUnopenedSealedTrafficHasNoReplyControls() {
        let app = launch(["--traffic-preview-test", "--traffic-approval-test"])
        openTraffic(app)
        XCTAssertTrue(app.staticTexts["Open the message in Mail to reply."].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["review-approval-ask"].exists)
        XCTAssertFalse(app.buttons["[SIGN + SEND REPLY]"].exists)
        capture(app, "unopened-traffic-no-reply")
    }

    @MainActor func testReviewWithAnOversizeActionHasNoSend() {
        let app = launch(["--approval-conversation-test", "--approval-ax5", "--approval-oversize"])
        let open = app.buttons["review-approval-ask"]
        XCTAssertTrue(open.waitForExistence(timeout: 5)); open.tap()
        typeYesAndReview(app)
        XCTAssertTrue(app.staticTexts["approval-layout-blocked"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["send-approval-yes"].exists)
        capture(app, "oversize-approval-no-send")
    }

    @MainActor func testArrivalDuringReviewNeverRetargetsTheReviewedYes() {
        let app = launch(["--approval-conversation-test", "--approval-ready", "--approval-arrival-test"])
        let open = app.buttons["review-approval-ask"]
        XCTAssertTrue(open.waitForExistence(timeout: 5)); open.tap()
        typeYesAndReview(app)
        assertSendAndActionFit(app)
        app.buttons["approval-test-deliver-next"].tap()

        // SwiftUI can dismiss the replaced launcher or leave its immutable review
        // open. Neither outcome may apply the reviewed yes to the new ask.
        let send = app.buttons["send-approval-yes"]
        if send.exists {
            assertSendAndActionFit(app)
            app.buttons["Cancel"].tap()
        }
        XCTAssertTrue(open.waitForExistence(timeout: 5)); open.tap()
        let input = app.textFields["approval-reply-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertNotEqual(input.value as? String, "yes")
        XCTAssertFalse(send.exists)
        typeYesAndReview(app)
        assertSendAndActionFit(app, expectedAction: "Hold the sample refund")
    }

    @MainActor func testReviewShowsWhySendCannotProceed() {
        for (flags, reason) in [
            (["--approval-offline"], "Phone is not connected."),
            (["--approval-other-pending"], "Open the original approval ask to retry."),
            ([], "Reply not confirmed."),
        ] {
            let app = launch(["--approval-conversation-test", "--approval-ready"] + flags)
            let open = app.buttons["review-approval-ask"]
            XCTAssertTrue(open.waitForExistence(timeout: 5)); open.tap()
            typeYesAndReview(app)
            let send = app.buttons["send-approval-yes"]
            XCTAssertTrue(send.waitForExistence(timeout: 5))
            if flags.isEmpty { send.tap() }
            else { XCTAssertFalse(send.isEnabled) }
            let notice = app.staticTexts["approval-send-notice"]
            XCTAssertTrue(notice.waitForExistence(timeout: 5))
            XCTAssertTrue(notice.label.contains(reason))
            XCTAssertTrue(app.staticTexts["exact-approval-action"].exists)
            app.terminate()
        }
    }

    @MainActor func testAX5ReviewShowsFullActionOrExplicitFallbackInBothOrientations() async throws {
        let app = launch(["--approval-conversation-test", "--approval-ready", "--approval-ax5", "--approval-landscape"])
        defer { XCUIDevice.shared.orientation = .portrait }
        let open = app.buttons["review-approval-ask"]
        XCTAssertTrue(open.waitForExistence(timeout: 5)); open.tap()
        guard let input = hittableReplyInput(in: app) else { return }
        capture(app, "ax5-portrait-typing-field")
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCUIDevice.shared.orientation = .landscapeLeft
        try await waitForOrientation(app, landscape: true)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        XCTAssertFalse(app.buttons["send-approval-yes"].exists)
        capture(app, "ax5-landscape-keyboard-no-send")

        XCUIDevice.shared.orientation = .portrait
        try await waitForOrientation(app, landscape: false)
        guard let returnedInput = hittableReplyInput(in: app) else { return }
        returnedInput.tap(); returnedInput.typeText("yes\n")
        assertReviewLayout(app, wrapped: true)
        capture(app, "ax5-portrait-review")

        XCUIDevice.shared.orientation = .landscapeLeft
        try await waitForOrientation(app, landscape: true)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        assertReviewLayout(app)
        capture(app, "ax5-landscape-review")
    }

    @MainActor private func launch(_ arguments: [String]) -> XCUIApplication {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication(); app.launchArguments = arguments; app.launch(); return app
    }

    @MainActor private func openTraffic(_ app: XCUIApplication) {
        let row = app.buttons["traffic-row-4"]
        XCTAssertTrue(row.waitForExistence(timeout: 5)); row.tap()
        app.swipeUp()
    }

    @MainActor private func assertUnfolded(_ app: XCUIApplication) {
        let fullBody = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", digestLine)).firstMatch
        XCTAssertTrue(fullBody.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["[− fold]"].exists)
        XCTAssertFalse(app.buttons["[+ full message]"].exists)
    }

    @MainActor private func typeYesAndReview(_ app: XCUIApplication) {
        guard let input = hittableReplyInput(in: app) else { return }
        input.tap(); input.typeText("yes\n")
    }

    @MainActor private func hittableReplyInput(in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement? {
        let input = app.textFields["approval-reply-input"]
        let hittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: input)
        guard XCTWaiter.wait(for: [hittable], timeout: 5) == .completed, input.isHittable else {
            XCTFail("The approval reply field must be tappable without scrolling before typing.", file: file, line: line)
            return nil
        }
        return input
    }

    @MainActor private func assertReviewLayout(_ app: XCUIApplication, wrapped: Bool = false) {
        let send = app.buttons["send-approval-yes"]
        let fallback = app.staticTexts["approval-layout-blocked"]
        let review = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR identifier == %@",
            "send-approval-yes", "approval-layout-blocked")).firstMatch
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        if send.exists {
            XCTAssertFalse(fallback.exists)
            assertSendAndActionFit(app, wrapped: wrapped)
            let sender = app.staticTexts["approval-review-sender"]
            let expiry = app.staticTexts["approval-review-expiry"]
            XCTAssertEqual(sender.label, "Asked by Sample Desk")
            XCTAssertTrue(expiry.label.hasPrefix("Expires "))
            let window = app.windows.firstMatch.frame
            XCTAssertTrue(window.contains(sender.frame)); XCTAssertTrue(window.contains(expiry.frame))
            XCTAssertLessThanOrEqual(expiry.frame.maxY, app.staticTexts["exact-approval-action"].frame.minY)
        } else {
            XCTAssertTrue(fallback.exists)
            XCTAssertTrue(fallback.label.contains("Make text smaller to approve"))
        }
    }

    @MainActor private func assertSendAndActionFit(_ app: XCUIApplication, wrapped: Bool = false, expectedAction: String? = nil) {
        let send = app.buttons["send-approval-yes"]
        let exact = app.staticTexts["exact-approval-action"]
        XCTAssertTrue(send.waitForExistence(timeout: 5)); XCTAssertTrue(send.isHittable); XCTAssertTrue(send.isEnabled)
        XCTAssertTrue(exact.exists); XCTAssertEqual(exact.label, expectedAction ?? action)
        let window = app.windows.firstMatch.frame
        XCTAssertTrue(window.contains(exact.frame)); XCTAssertTrue(window.contains(send.frame))
        XCTAssertLessThan(exact.frame.maxY, send.frame.minY)
        if wrapped { XCTAssertGreaterThan(exact.frame.height, 80) }
    }

    @MainActor private func scrollUntilHittable(_ element: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(element.waitForExistence(timeout: 5))
        for _ in 0..<12 where !element.isHittable { app.swipeUp() }
        XCTAssertTrue(element.isHittable)
    }

    @MainActor private func waitForOrientation(_ app: XCUIApplication, landscape: Bool) async throws {
        for _ in 0..<30 {
            let frame = app.windows.firstMatch.frame
            if frame.width > 0, (frame.width > frame.height) == landscape { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTFail("approval fixture did not rotate to expected orientation")
    }

    @MainActor private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
    }
}
