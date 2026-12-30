import Foundation
import Testing
@testable import DraftKit

struct MentionsTests {
    let people = [RoomPerson(id: "1", name: "Sam"), RoomPerson(id: "2", name: "Sam Lee"), RoomPerson(id: "3", name: "Ada")]

    @Test func offersEveryoneInAChannelAndMembersInAChat() {
        #expect(Mentions.mentionable(in: Room(id: "r"), people: people, viewerId: "1").map(\.id) == ["2", "3"])
        #expect(Mentions.mentionable(in: Room(id: "r", kind: .dm, memberIds: ["1", "3"]), people: people, viewerId: "1").map(\.id) == ["3"])
    }

    @Test func readsWholeNamesLongestFirstAndNotInCode() {
        #expect(Mentions.ids(in: "hi @Sam Lee", people: people) == ["2"])
        #expect(Mentions.ids(in: "`@Ada` mail@Ada @Adam", people: people).isEmpty)
    }

    @Test func findsWhereToMarkEachName() {
        let body = "👋 @sam lee, `@Ada` and @Ada"
        let marked = Mentions.ranges(in: body, names: ["Sam", "Sam Lee", "Ada"]).map { (body as NSString).substring(with: $0) }
        #expect(marked == ["@sam lee", "@Ada"])
    }

    @Test func completesTheNameBeingTyped() {
        #expect(Mentions.query(in: "hi @Sam L") == "Sam L")
        #expect(Mentions.query(in: "mail@Sam") == nil)
        #expect(Mentions.complete("hi @le", with: people[1]) == "hi @Sam Lee ")
    }
}
