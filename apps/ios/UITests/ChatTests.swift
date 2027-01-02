import XCTest

final class ChatTests: DraftTestCase {
    private let mark = String(UUID().uuidString.prefix(6))

    func testSendReceiveEditAndReply() throws {
        signIn()
        openRoom("general")
        say("Hello \(mark)")
        wait(text("Hello \(mark)"), 5, "a sent message shows")
        let waiting = element("pending-message")
        XCTAssert(waiting.waitForNonExistence(timeout: 10), "the server takes the message")

        try teammate(says: "Hi back \(mark)")
        wait(text("Hi back \(mark)"), 5, "a teammate's message arrives by itself")

        text("Hello \(mark)").press(forDuration: 0.8)
        wait(element("menu-Edit message")); shot("20-message-menu")
        element("menu-Edit message").tap()
        element("composer").tap(); element("composer").typeText(" changed"); app.buttons["send"].tap()
        wait(text("(edited)"), 10, "the edit is saved")

        text("Hi back \(mark)").tap()
        wait(app.navigationBars.staticTexts["Thread"]); wait(element("composer"))
        say("In the thread \(mark)")
        wait(text("In the thread \(mark)"), 5)
        XCTAssert(element("pending-message").waitForNonExistence(timeout: 10))
        shot("21-thread-reply")
        back()
        wait(element("open-replies"))
        shot("22-room-after")
    }

    func testReactions() throws {
        signIn()
        openRoom("general")
        say("React to \(mark)")
        XCTAssert(element("pending-message").waitForNonExistence(timeout: 10), "the server takes the message")

        text("React to \(mark)").press(forDuration: 0.8)
        wait(element("quick-👍")); shot("26-reaction-menu")
        element("quick-👍").tap()
        wait(element("reaction-👍"), 5, "the reaction shows under the message")

        element("add-reaction").tap()
        wait(element("emoji-search")); shot("27-emoji-picker")
        element("emoji-search").tap(); element("emoji-search").typeText("rocket")
        element("emoji-🚀").tap()
        wait(element("reaction-🚀"), 5)
        shot("28-reactions")

        element("reaction-👍").tap()
        XCTAssert(element("reaction-👍").waitForNonExistence(timeout: 5), "a tap takes your reaction back")
    }

    func testUnreadOpensAtTheFirstNewMessage() throws {
        signIn()
        open(tab: "Home")
        for index in 1...3 { try teammate(says: "Unread \(index) \(mark)") }
        open(tab: "Channels")
        sleep(2)
        shot("23-unread-list")
        openRoom("general")
        wait(text("New"), 5, "the line above the first new message shows")
        shot("24-unread-room")
        back(); sleep(2)
        shot("25-read-list")
    }

    func testMentionFromTheList() {
        signIn()
        openRoom("general")
        element("composer").tap(); element("composer").typeText("\(mark) @Sam")
        let person = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'mention-'")).firstMatch
        wait(person); person.tap()
        XCTAssertEqual(element("composer").value as? String, "\(mark) @Sam Reyes ")
        element("composer").typeText("look")
        shot("21-mention-typed")
        app.buttons["send"].tap()
        XCTAssert(element("pending-message").waitForNonExistence(timeout: 10), "the server takes the mention")
        shot("22-mention-sent")
    }

    func testDraftSurvivesLeaving() {
        signIn()
        openRoom("general")
        element("composer").tap(); element("composer").typeText("Not finished \(mark)")
        sleep(1)
        app.terminate(); app.launch()
        openRoom("general")
        XCTAssertEqual(element("composer").value as? String, "Not finished \(mark)")
        element("composer").tap()
        element("composer").typeText(" more")
        XCTAssertEqual(element("composer").value as? String, "Not finished \(mark) more", "typing goes on from the end of the draft")
        element("composer").typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40))
        XCTAssertEqual(element("composer").value as? String, "")
        sleep(1)
    }

    func testNewGroupAndPicture() {
        signIn()
        open(tab: "DMs")
        element("new-chat").tap()
        element("person-Sam Reyes").tap(); element("person-Mina Park").tap()
        let name = app.textFields["chat-name"]; wait(name); name.tap(); name.typeText("Group \(mark)")
        shot("26-new-group")
        element("create-chat").tap()
        wait(element("composer"), 15)
        app.buttons["attach"].tap(); app.buttons["Photos"].tap()
        let photo = app.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo'")).firstMatch
        wait(photo, 20); photo.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons.matching(NSPredicate(format: "label IN {'Add', 'Done'}")).firstMatch.tap()
        let send = app.buttons["send"]
        expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: send); waitForExpectations(timeout: 20)
        shot("27-attached")
        send.tap()
        wait(element("picture"), 30, "the picture is sent")
        sleep(3)
        shot("28-picture")
        element("picture").tap(); wait(element("close-picture")); sleep(1); shot("29-viewer"); element("close-picture").tap()
    }

    /// The whole history takes six minutes to swipe through, so it runs only with DRAFT_LONG=1.
    func testScrollThroughHistory() {
        let isLong = Self.settings["DRAFT_LONG"] == "1"
        signIn()
        openRoom("roastery")
        let list = app.collectionViews["messages"]
        let start = text("This is the start of # roastery")
        /// The number at the start of a message that is on screen.
        func position() -> Int { app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", "[0-9]+: .*")).allElementsBoundByIndex.lazy.compactMap { Int($0.label.prefix { $0.isNumber }) }.first ?? 5_000 }
        let began = Date()
        for _ in 0..<260 {
            if isLong ? start.exists : position() < 4_500 { break }
            for _ in 0..<4 { list.swipeDown(velocity: 6_000) }
        }
        XCTAssert(isLong ? start.exists : position() < 4_500, "older messages keep loading")
        print("scrolled back in \(Int(Date().timeIntervalSince(began))) s")
        shot("30-start-of-room")
        element("to-end").tap()
        wait(text("5000: "), 5)
    }
}
