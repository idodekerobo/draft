import Foundation
import Testing
@testable import DraftKit

struct ModelTests {
    @Test(arguments: [
        ("2026-12-26T05:01:02.123456+00:00", 1_798_261_262.123456),
        ("2026-12-26T05:01:02Z", 1_798_261_262),
        ("2026-12-26T00:01:02.5-05:00", 1_798_261_262.5),
        ("2024-02-29T23:59:59.999Z", 1_709_251_199.999),
    ]) func readsDates(text: String, expected: Double) throws {
        let date = try #require(ISODate.parse(text))
        #expect(abs(date.timeIntervalSince1970 - expected) < 0.00001)
        #expect(ISODate.parse(ISODate.format(date)) == date)
    }

    @Test func onlyDraftsOwnRoomLinksOpenInTheApp() {
        let env = DraftEnvironment(name: "t", apiURL: URL(string: "https://api.test")!, webURL: URL(string: "https://app.test")!, supabaseURL: URL(string: "https://s.test")!, supabaseKey: "k", callbackScheme: "draftapp")
        let id = "6f9619ff-8b86-4011-b42d-00c04fc964ff"
        #expect(env.roomId(in: URL(string: "https://app.test/rooms/\(id)")!) == id)
        for link in ["https://evil.test/rooms/\(id)", "http://app.test/rooms/\(id)", "https://app.test/rooms/x", "https://app.test/sessions/\(id)", "https://app.test.evil.test/rooms/\(id)"] {
            #expect(env.roomId(in: URL(string: link)!) == nil)
        }
    }

    @Test func anAgentNeverLooksLikeAPerson() {
        let name: (String) -> String = { _ in "Ana" }
        #expect(authorLabel(RoomMessage(id: "1", roomId: "r", seq: 1, changeSeq: 1, authorKind: .agent), nameOf: name) == "Draft")
        #expect(authorLabel(RoomMessage(id: "1", roomId: "r", seq: 1, changeSeq: 1, authorKind: .agent, authorUserId: "a", agentRunId: "x"), nameOf: name) == "Draft, for Ana")
        #expect(authorLabel(RoomMessage(id: "1", roomId: "r", seq: 1, changeSeq: 1, authorKind: .agent, authorUserId: "a"), nameOf: name) == "Ana's agent")
        #expect(authorLabel(RoomMessage(id: "1", roomId: "r", seq: 1, changeSeq: 1), nameOf: name) == "Former teammate")
    }

    @Test func reactionsDecodeAndAnOlderAnswerHasNone() throws {
        let older = #"{"id":"1","roomId":"r","seq":1,"changeSeq":1,"authorKind":"person","body":"x","createdAt":"2026-12-28T09:00:00Z"}"#
        #expect(try DraftJSON.decoder.decode(RoomMessage.self, from: Data(older.utf8)).reactions.isEmpty)
        let newer = older.dropLast() + #","reactions":[{"emoji":"👍","userIds":["a","b"],"agentUserIds":["a"]}]}"#
        let message = try DraftJSON.decoder.decode(RoomMessage.self, from: Data(newer.utf8))
        #expect(message.reactions.first?.count == 3)
        #expect(message.reactions.first?.names(viewerId: "a", nameOf: { $0 == "b" ? "Bo" : "?" }) == "You, Bo, Your agent")
        #expect(try DraftJSON.decoder.decode(RoomMessage.self, from: DraftJSON.encoder.encode(message)).reactions == message.reactions)
    }

    @Test func theEmojiListLoadsAndHidesWhatCannotBeDrawn() {
        let groups = EmojiList.groups
        #expect(groups.count == 9)
        #expect(groups.flatMap(\.emojis).contains { $0.emoji == "👍️" || $0.emoji == "👍" })
        #expect(groups.flatMap(\.emojis).contains { $0.emoji == "❤️" })
        #expect(EmojiList.canDraw("🇺🇸"))
        #expect(!EmojiList.canDraw("\u{1FAFF}"))
        #expect(EmojiList.search("thumbs up").contains { $0.emoji == "👍️" || $0.emoji == "👍" })
    }

    @Test func aWebhookPostHasTheNameOfItsApp() throws {
        let json = #"{"id":"1","roomId":"r","seq":1,"changeSeq":1,"authorKind":"agent","authorUserId":null,"agentRunId":null,"threadRootId":null,"body":"New order","metadata":{"appName":"Orders","webhookId":"w"},"createdAt":"2026-12-28T09:00:00Z","editedAt":null,"files":[]}"#
        let message = try DraftJSON.decoder.decode(RoomMessage.self, from: Data(json.utf8))
        #expect(message.app?.id == "w")
        #expect(authorLabel(message, nameOf: { _ in "Ana" }) == "Orders")
        // The saved copy keeps it.
        #expect(try DraftJSON.decoder.decode(RoomMessage.self, from: DraftJSON.encoder.encode(message)).app?.name == "Orders")
        // Only the server can say so: a person's message with the same words stays the person's.
        #expect(RoomMessage(id: "2", roomId: "r", seq: 2, changeSeq: 2, authorUserId: "a", metadata: message.metadata).app == nil)
    }
}
