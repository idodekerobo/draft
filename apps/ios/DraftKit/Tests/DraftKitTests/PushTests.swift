import Foundation
import Testing
@testable import DraftKit

struct PushTests {
    @Test func readsWhatANotificationOpens() {
        let target: [String: Any] = ["kind": "room", "workspaceId": "w", "roomId": "r", "threadRootId": NSNull(), "messageId": "m"]
        let read = PushTarget(userInfo: ["target": target])
        #expect(read?.roomId == "r")
        #expect(read?.threadRootId == nil)
        #expect(PushTarget(userInfo: ["target": ["kind": "routine"]]) == nil)
    }

    @Test func usesTheServersNamesForCategories() {
        #expect(PushCategory.allCases.map(\.rawValue) == ["dm", "mention", "thread_reply", "channel_message"])
    }
}
