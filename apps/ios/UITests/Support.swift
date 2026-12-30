import XCTest

/// Drives the app against staging as the test team from `scripts/seed.ts`. The Makefile passes the team in the environment.
class DraftTestCase: XCTestCase {
    let app = XCUIApplication()
    static let settings = ProcessInfo.processInfo.environment

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipIf(Self.settings["DRAFT_TEST_EMAIL"] == nil, "Run `make test-ios`, which passes the test team.")
    }

    func signIn(_ arguments: [String] = []) {
        app.launchArguments = arguments + ["-noPushPrompt", "YES"]
        app.launch()
        let email = app.textFields["sign-in-email"]
        if app.tabBars.firstMatch.waitForExistence(timeout: 3) { return }
        // A team that was deleted leaves its sign-in on the simulator.
        if !email.waitForExistence(timeout: 5), app.buttons["Sign out"].exists { app.buttons["Sign out"].tap() }
        if email.waitForExistence(timeout: 10) {
            email.tap(); email.typeText(Self.settings["DRAFT_TEST_EMAIL"]!)
            let password = app.secureTextFields["sign-in-password"]
            password.tap(); password.typeText(Self.settings["DRAFT_TEST_PASSWORD"]!)
            app.buttons["sign-in-submit"].tap()
            dismissSavePassword()
        }
        XCTAssert(app.tabBars.firstMatch.waitForExistence(timeout: 20), "the tabs show after sign-in")
    }

    private func dismissSavePassword() {
        // iOS 18 shows the question outside the app.
        let places = [app, XCUIApplication(bundleIdentifier: "com.apple.springboard")]
        for _ in 0..<8 {
            for button in places.map({ $0.buttons["Not Now"] }) where button.exists {
                // A tap while the question is still appearing does nothing, so it can take more than one.
                for _ in 0..<4 where button.exists { settle(button); if button.exists { button.tap() }; _ = button.waitForNonExistence(timeout: 3) }
                XCTAssertFalse(button.exists, "the password question is gone")
                settle(app.tabBars.firstMatch)
                return
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
    }

    /// Waits until something stopped moving, because a tap goes to where it was.
    func settle(_ element: XCUIElement) {
        var last = CGRect.null
        for _ in 0..<20 {
            Thread.sleep(forTimeInterval: 0.5)
            let now = element.exists ? element.frame : .null
            if !now.isNull, now == last { return }
            last = now
        }
    }

    func element(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    func wait(_ element: XCUIElement, _ seconds: TimeInterval = 10, _ what: String? = nil) { XCTAssert(element.waitForExistence(timeout: seconds), what ?? "\(element) shows") }

    func open(tab: String) { app.tabBars.buttons[tab].tap() }
    func openRoom(_ name: String) { open(tab: "Channels"); let row = element("chat-\(name)"); wait(row); row.tap(); wait(element("composer")) }
    func back() { app.navigationBars.buttons.element(boundBy: 0).tap() }

    /// Writes in #general as the teammate.
    func teammate(says text: String, inThread root: String? = nil) throws {
        var request = URLRequest(url: URL(string: "\(Self.settings["DRAFT_API"]!)/workspaces/\(Self.settings["DRAFT_WORKSPACE"]!)/rooms/\(Self.settings["DRAFT_GENERAL"]!)/messages")!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(Self.settings["DRAFT_TEAMMATE_TOKEN"]!)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["id": UUID().uuidString.lowercased(), "body": text, "threadRootId": root as Any? ?? NSNull(), "fileIds": []])
        let done = expectation(description: "the teammate's message is sent")
        URLSession.shared.dataTask(with: request) { _, response, _ in
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 201)
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 15)
    }

    func text(_ words: String) -> XCUIElement { app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }
    func say(_ words: String) { let box = element("composer"); box.tap(); box.typeText(words); app.buttons["send"].tap() }

    /// Kept with the test result, and also written to a folder when one is named.
    func shot(_ name: String) {
        let picture = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let folder = Self.settings["DRAFT_SHOTS"] { try? picture.pngRepresentation.write(to: URL(fileURLWithPath: folder).appending(path: "\(name).png")) }
    }
}
