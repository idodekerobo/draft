import XCTest

/// Opens every screen once and keeps a picture of it.
final class TourTests: DraftTestCase {
    func testTour() {
        signIn()
        shot("01-home")
        element("home-switch").buttons.element(boundBy: 1).tap()
        wait(element("home-composer"), 20)
        shot("02-home-chat")
        open(tab: "Channels")
        wait(element("chat-roastery"))
        shot("03-chats")
        openRoom("general")
        shot("04-room")
        element("open-replies").tap()
        wait(app.navigationBars["Thread"])
        shot("05-thread")
        back(); back()
        openRoom("roastery")
        shot("06-long-room")
        back()
        element("new-chat").tap()
        shot("07-new-chat")
        app.buttons["Cancel"].tap()
        open(tab: "DMs")
        shot("08-direct")
        open(tab: "More")
        shot("09-more")
        for (index, page) in ["Routines", "Context", "Activity", "Connections", "Settings"].enumerated() {
            element("more-\(page)").tap()
            wait(app.navigationBars[page])
            sleep(2)
            shot("1\(index)-\(page.lowercased())")
            back()
        }
    }
}
