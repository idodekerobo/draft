import XCTest

final class HomeAndMoreTests: DraftTestCase {
    private let mark = String(UUID().uuidString.prefix(6))

    func testNeedsYou() {
        signIn()
        let action = element("needs-Action")
        wait(action, 15)
        action.buttons["Done"].tap()
        wait(element("toast")); shot("40-undo")
        app.buttons["Undo"].tap()
        wait(action, 10, "Undo brings the row back")
        action.buttons["Done"].tap()
        XCTAssert(action.waitForNonExistence(timeout: 10))
        // The cards below slide up.
        settle(element("answer"))
        element("answer").tap(); element("answer").typeText("The second week")
        app.buttons["Send answer"].tap()
        XCTAssert(element("needs-Question").waitForNonExistence(timeout: 10))
        element("needs-Teammate").buttons["Approve"].tap()
        XCTAssert(element("needs-Teammate").waitForNonExistence(timeout: 10))
        shot("41-home-empty")
    }

    func testChatWithDraft() {
        signIn()
        element("home-switch").buttons.element(boundBy: 1).tap()
        let box = element("home-composer"); wait(box, 20); box.tap()
        box.typeText("Reply with only the word pineapple\(mark), in capital letters.")
        element("home-send").tap()
        wait(app.staticTexts.matching(NSPredicate(format: "label == %@", "PINEAPPLE\(mark)")).firstMatch, 60, "Draft answers")
        shot("42-draft-answer")
    }

    func testModels() {
        signIn()
        element("home-switch").buttons.element(boundBy: 1).tap()
        let model = app.buttons["Model"]; wait(model, 20); model.tap()
        for name in ["Fable 5.2", "Opus 5.6", "Sonnet 5.6", "Haiku 5.5"] { wait(app.buttons["Claude \(name) (latest)"]) }
        shot("42-models")
    }

    func testRoutine() {
        signIn()
        open(tab: "More"); element("more-Routines").tap()
        wait(element("new-routine")); element("new-routine").tap()
        let title = app.textFields["routine-title"]; wait(title); title.tap(); title.typeText("Test \(mark)")
        element("routine-prompt").tap(); element("routine-prompt").typeText("Say hello.")
        shot("43-routine-form")
        element("save-routine").tap()
        let row = element("routine-Test \(mark)"); wait(row, 15); row.tap()
        wait(element("edit-routine")); shot("44-routine")
        element("edit-routine").tap()
        wait(title); title.tap(); title.typeText(" two"); element("save-routine").tap()
        wait(text("Test \(mark) two"), 10)
        app.swipeUp()
        app.buttons["Delete routine"].tap()
        app.buttons["Delete"].firstMatch.tap()
        XCTAssert(element("routine-Test \(mark) two").waitForNonExistence(timeout: 10))
    }

    func testRoutineOnATrigger() throws {
        signIn()
        open(tab: "More"); element("more-Routines").tap()
        wait(element("new-routine")); element("new-routine").tap()
        let title = app.textFields["routine-title"]; wait(title); title.tap(); title.typeText("Test \(mark)")
        element("routine-prompt").tap(); element("routine-prompt").typeText("Say hello.")
        app.buttons["On a trigger"].tap()
        let merged = app.switches["trigger-github.pull_request_merged"]
        try XCTSkipUnless(merged.waitForExistence(timeout: 5), "Needs a team with GitHub connected.")
        merged.switches.firstMatch.tap(); shot("46-routine-trigger")
        element("save-routine").tap()
        let row = element("routine-Test \(mark)"); wait(row, 15)
        settle(row); row.tap()
        wait(text("pull request is merged")); shot("47-routine-on-trigger")
        element("edit-routine").tap()
        wait(merged); XCTAssertEqual(merged.value as? String, "1")
        app.buttons["On a schedule"].tap(); element("save-routine").tap()
        wait(text("Daily at")); wait(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Next' AND label CONTAINS ' 9:00'")).firstMatch, 10, "the next run is at nine here, not in UTC"); shot("48-routine-back-on-schedule")
    }

    func testRunDetails() {
        signIn()
        open(tab: "More"); element("more-Activity").tap()
        let run = element("activity-Late deliveries"); wait(run, 15); shot("50-activity"); run.tap()
        wait(element("run-status")); wait(text("I'll read the orders first."))
        app.buttons.matching(NSPredicate(format: "label CONTAINS ' steps'")).firstMatch.tap()
        wait(text("grep -n late orders/0.md")); shot("51-run")
        app.buttons.matching(NSPredicate(format: "label CONTAINS ' steps'")).firstMatch.tap()
        // The last words are on the second page.
        for _ in 0..<4 where !text("were late.").isHittable { app.swipeUp() }
        wait(text("Corner Table were late.")); shot("52-run-end")
        back()
        let update = element("activity-Manual context update"); wait(update); update.tap()
        wait(text("Review")); shot("53-update"); text("Review").tap()
        wait(text("Review the new sources.")); back(); back(); back()
        element("more-Routines").tap()
        let routine = element("routine-Late deliveries"); wait(routine, 15); routine.tap()
        let failed = text("The agent could not sign in."); wait(failed); failed.tap()
        wait(element("run-status")); XCTAssert(element("run-status").label.contains("Failed")); shot("54-failed-run")
    }

    func testContextDocument() {
        signIn()
        open(tab: "More"); element("more-Context").tap()
        let document = element("document-product/index.md"); wait(document); document.tap()
        wait(text("Harbor")); shot("45-document")
    }

    func testSignOut() {
        signIn()
        open(tab: "More"); element("more-Settings").tap()
        app.swipeUp()
        element("sign-out").tap()
        wait(app.textFields["sign-in-email"]); shot("46-sign-in")
        app.terminate(); app.launch()
        wait(app.textFields["sign-in-email"], 10, "the app stays signed out")
    }
}
