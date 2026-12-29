import Foundation
import Testing
@testable import DraftKit

struct FreshnessTests {
    @Test func aReadDuringTheRequestAsksAgain() {
        var freshness = Freshness()
        let ticket = freshness.ask()
        #expect(freshness.judge("r", ticket) == .use)
        freshness.read(["r"])
        #expect(freshness.judge("r", ticket) == .askAgain)
        #expect(freshness.judge("other", ticket) == .use)
        #expect(freshness.judge("r", freshness.ask()) == .use)
    }

    @Test func aRoomLostDuringTheRequestStaysLost() {
        var freshness = Freshness()
        let ticket = freshness.ask()
        freshness.removed("r"); freshness.read(["r"])
        #expect(freshness.judge("r", ticket) == .drop)
        #expect(freshness.judge("r", freshness.ask()) == .use)
    }

    @Test func aListCannotKnowARoomMadeAfterIt() {
        var freshness = Freshness()
        freshness.added("old")
        let ticket = freshness.ask()
        freshness.added("new")
        #expect(freshness.roomsAdded(since: ticket) == ["new"])
    }
}

struct OutboxTests {
    let file = OutboxFile(id: "f", name: "a.jpg", sizeBytes: 1, mime: "image/jpeg", localName: "a.jpg")
    let saved = RoomFile(id: "s", name: "a.jpg", mime: "image/jpeg", sizeBytes: 1)
    func refused(_ code: String) -> APIError { .refused(code: code, status: 400, message: nil, field: nil) }
    func outbox(files: Bool = false) -> Outbox { Outbox([OutboxMessage(id: "m", roomId: "r", threadRootId: nil, body: "hi", files: files ? [file] : [])]) }

    @Test func aFileGoesStepByStep() {
        var outbox = outbox(files: true)
        #expect(outbox.step("m") == .upload(file))
        outbox.uploadPlaced("f", of: "m", serverId: "s")
        guard case .confirm(_, serverId: "s") = outbox.step("m") else { Issue.record("not confirmed"); return }
        outbox.uploadReady("f", of: "m", saved)
        #expect(outbox.step("m") == .post(fileIds: ["s"]))
        // The server deletes it after a day.
        guard case .upload = outbox.step("m", now: .now.addingTimeInterval(21 * 3600)) else { Issue.record("not made again"); return }
    }

    @Test func aFailedMessageHoldsTheOnesBehindItAndAnArrivedOneDoesNot() {
        var outbox = outbox()
        outbox.add(OutboxMessage(id: "n", roomId: "r", threadRootId: nil, body: "next", files: []))
        outbox.add(OutboxMessage(id: "o", roomId: "other", threadRootId: nil, body: "other", files: []))
        #expect(outbox.went(wrong: refused("room_archived"), at: .post(fileIds: []), of: "m") == .stop)
        #expect(outbox["m"]?.failure == "room_archived")
        #expect(outbox.next(in: "r") == nil)
        #expect(outbox.next(in: "other")?.id == "o")
        outbox.retry("m")
        #expect(outbox.next(in: "r")?.id == "m")
        outbox.arrived("m", changeSeq: 7)
        #expect(outbox.next(in: "r")?.id == "n")
        #expect(outbox.arrived(in: "r", through: 6).isEmpty)
        #expect(outbox.arrived(in: "r", through: 7) == ["m"])
    }

    @Test func aServerThatKeepsFailingStopsAndNoConnectionDoesNot() {
        var outbox = outbox()
        for tries in 1...20 { #expect(outbox.went(wrong: APIError.offline, at: .post(fileIds: []), of: "m") == .pause(tries: tries)) }
        for _ in 1..<Outbox.patience { guard case .pause = outbox.went(wrong: APIError.unclear(status: 502), at: .post(fileIds: []), of: "m") else { Issue.record("stopped early"); return } }
        #expect(outbox.went(wrong: APIError.unclear(status: 502), at: .post(fileIds: []), of: "m") == .stop)
    }

    @Test(arguments: ["file_not_ready", "file_not_found"]) func aFileTheServerKeepsRefusingIsNotSentForever(code: String) throws {
        var outbox = outbox(files: true)
        for round in 0..<10 {
            let next = outbox.step("m")
            let step = try #require(next)
            switch step {
            case .upload: outbox.uploadPlaced("f", of: "m", serverId: "s")
            case .confirm: outbox.uploadReady("f", of: "m", saved)
            case .post: if outbox.went(wrong: refused(code), at: step, of: "m") == .stop { #expect(round > 2); return }
            }
        }
        Issue.record("never stopped")
    }

    @Test func aReplyAFullThreadRefusedGoesBackToTheChat() {
        var outbox = Outbox([OutboxMessage(id: "m", roomId: "r", threadRootId: "root", body: "hi", files: [])])
        #expect(outbox["m"]?.draftPlace == "root")
        _ = outbox.went(wrong: refused("thread_full"), at: .post(fileIds: []), of: "m")
        #expect(outbox["m"]?.draftPlace == "r")
    }

    @Test func aFailureSavedByAnOlderBuildStillOpens() throws {
        let old = Data(#"{"failed":{"reason":"This chat is archived."}}"#.utf8)
        #expect(try JSONDecoder().decode(OutboxMessage.State.self, from: old) == .failed(code: "This chat is archived."))
    }
}
