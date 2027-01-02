import Foundation
import Testing
@testable import DraftKit

@MainActor
struct RoomsEngineTests {
    final class Phone {
        let server: FakeServer, api: FakeAPI, folder: URL, person: String
        private(set) var engine: RoomsEngine
        private var store: LocalStore
        @MainActor init(_ server: FakeServer, _ person: String = "ada") throws {
            self.server = server; self.person = person
            api = FakeAPI(server, person); folder = scratchFolder()
            store = try LocalStore(folder: folder)
            engine = RoomsEngine(viewerId: person, api: api, store: store, signals: FakeSignals(server: server, person: person), retryDelay: { _ in .milliseconds(3) })
        }
        /// iOS ends the app without a word, and the person opens it again.
        @MainActor func relaunch() throws {
            engine.pause()
            // A closed app reports nothing, but here the old engine still runs.
            engine.onDelivery = nil
            let old = engine
            store.finishWriting()
            store = try LocalStore(folder: folder)
            engine = RoomsEngine(viewerId: person, api: api, store: store, signals: FakeSignals(server: server, person: person), retryDelay: { _ in .milliseconds(3) })
            _ = old
        }
        @MainActor func bodies(_ room: String) -> [String] { engine.room(room)?.messages.map(\.body) ?? [] }
    }

    func matches(_ phone: Phone, _ room: String) throws {
        let truth = try phone.server.snapshot(room, for: phone.person)
        let held = try #require(phone.engine.room(room))
        #expect(held.lastChangeSeq == truth.lastChangeSeq)
        #expect(held.unread == truth.unread)
        #expect(held.hasThreadNews == truth.hasThreadNews)
        #expect(Array(held.messages.suffix(truth.messages.count)) == truth.messages)
    }

    @Test func liveMessagesArriveAndCount() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.load == .ready }
        let root = try server.post("r", by: "ada", "question")
        try server.post("r", by: "sam", "hello")
        try server.post("r", by: "sam", "answer", root: root.id)
        try await until("messages") { phone.engine.room("r")?.lastSeq == 3 }
        try matches(phone, "r")
        #expect(phone.engine.room("r")?.unread == 1)
        #expect(phone.engine.room("r")?.hasThreadNews == true)
    }

    @Test func aReactionShowsAtOnceAndReachesTheOtherPhone() async throws {
        let server = FakeServer(); server.addRoom("r")
        let ada = try Phone(server), sam = try Phone(server, "sam")
        ada.engine.start(); sam.engine.start()
        try await until("load") { ada.engine.load == .ready && sam.engine.load == .ready && server.listeners.count == 2 }
        let message = try server.post("r", by: "sam", "ship it")
        try await until("message") { ada.engine.room("r")?.lastSeq == 1 && sam.engine.room("r")?.lastSeq == 1 }

        try await ada.engine.react(message, emoji: "👍", on: true)
        try await until("reaction") { sam.engine.room("r")?.messages.first?.reactions == [RoomReaction(emoji: "👍", userIds: ["ada"])] }
        try matches(ada, "r")
        #expect(sam.engine.room("r")?.unread == 0)

        try await ada.engine.react(message, emoji: "👍", on: false)
        try await until("removed") { sam.engine.room("r")?.messages.first?.reactions == [] }
        try matches(ada, "r")
    }

    @Test func aReactionThatFailsIsPutBack() async throws {
        let server = FakeServer(); server.addRoom("r")
        let ada = try Phone(server)
        ada.engine.start()
        try await until("load") { ada.engine.load == .ready && server.listeners["ada"] != nil }
        let message = try server.post("r", by: "sam", "ship it")
        try await until("message") { ada.engine.room("r")?.lastSeq == 1 }
        try await ada.engine.react(message, emoji: "🎉", on: true)
        ada.api.offline = true
        await #expect(throws: APIError.self) { try await ada.engine.react(message, emoji: "👍", on: true) }
        // Asking for what is already there sends nothing, so nothing can be taken away.
        try await ada.engine.react(message, emoji: "🎉", on: true)
        #expect(ada.engine.room("r")?.messages.first?.reactions == [RoomReaction(emoji: "🎉", userIds: ["ada"])])
    }

    @Test func aMissedChangeIsRepairedAtTheNextOne() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.load == .ready && server.listeners["ada"] != nil }
        server.deaf = ["ada"]
        for index in 0..<3 { try server.post("r", by: "sam", "missed \(index)") }
        server.deaf = []
        try server.post("r", by: "sam", "heard")
        try await until("repair") { phone.bodies("r").count == 4 }
        try matches(phone, "r")
    }

    @Test func anOldEditMissedOfflineShowsInLoadedHistory() async throws {
        let server = FakeServer(); server.addRoom("r")
        let first = try server.post("r", by: "sam", "old text")
        for index in 1..<100 { try server.post("r", by: "sam", "m\(index)") }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        while !phone.engine.reachedStart("r") { #expect(await phone.engine.loadOlder("r")) }
        #expect(phone.bodies("r").count == 100)
        try server.edit("r", first.id, "new text")
        #expect(await phone.engine.refresh())
        #expect(phone.bodies("r").count == 100)
        #expect(phone.bodies("r").first == "new text")
    }

    @Test func anEditDuringAPageRequestIsNotUndoneByThePage() async throws {
        let server = FakeServer(); server.addRoom("r")
        var ids: [String] = []
        for index in 0..<60 { ids.append(try server.post("r", by: "sam", "m\(index)").id) }
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.load == .ready && server.listeners["ada"] != nil }
        phone.api.beforeAnswer = { [api = phone.api] what in
            guard what == "older" else { return }
            api.beforeAnswer = nil
            _ = try? server.edit("r", ids[3], "edited")
            try? await Task.sleep(for: .milliseconds(20))
        }
        #expect(await phone.engine.loadOlder("r"))
        #expect(phone.bodies("r")[3] == "edited")
    }

    @Test func offlineMessagesArriveOnceAndInOrder() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        phone.api.offline = true
        for body in ["one", "two", "three"] { phone.engine.send(roomId: "r", threadRootId: nil, body: body, files: []) }
        try await until("offline") { phone.engine.isOffline }
        #expect(phone.engine.pending(roomId: "r", threadRootId: nil).map(\.body) == ["one", "two", "three"])
        try phone.relaunch()
        #expect(phone.engine.pending(roomId: "r", threadRootId: nil).count == 3)
        phone.api.offline = false
        phone.engine.start()
        try await until("sent") { !phone.engine.hasUnsent }
        #expect(server.messages["r"]!.map(\.body) == ["one", "two", "three"])
        try matches(phone, "r")
    }

    @Test(arguments: [true, false]) func aLostAnswerDoesNotSendTwice(relaunch: Bool) async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        var sent: [String] = []
        phone.engine.onDelivery = { message, delivery in if delivery == .sent { sent.append(message.body) } }
        #expect(await phone.engine.refresh())
        phone.api.loseAnswers = 1
        phone.engine.send(roomId: "r", threadRootId: nil, body: "once", files: [])
        try await until("server") { server.messages["r"]!.count == 1 }
        if relaunch {
            try phone.relaunch()
            phone.engine.onDelivery = { message, delivery in if delivery == .sent { sent.append(message.body) } }
            phone.engine.start()
        }
        try await until("settled") { !phone.engine.hasUnsent }
        #expect(server.messages["r"]!.count == 1)
        #expect(sent == ["once"])
        #expect(phone.bodies("r") == ["once"])
        try phone.relaunch()
        #expect(!phone.engine.hasUnsent)
        #expect(phone.bodies("r") == ["once"])
    }

    /// The phone missed a change, and the connection goes right after the message arrived. It must not vanish from the chat.
    @Test(arguments: [true, false]) func aSentMessageStaysOnScreenUntilTheRoomShowsIt(isReply: Bool) async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "sam", "root")
        let phone = try Phone(server)
        var sent = 0
        phone.engine.onDelivery = { if $1 == .sent { sent += 1 } }
        #expect(await phone.engine.refresh())
        try server.post("r", by: "sam", "missed")
        phone.api.beforeAnswer = { [api = phone.api] what in if what == "send" { api.offline = true } }
        phone.engine.send(roomId: "r", threadRootId: isReply ? root.id : nil, body: "mine", files: [])
        try await until("arrived") { phone.engine.outbox.first?.hasArrived == true }
        try await Task.sleep(for: .milliseconds(30))
        #expect(phone.engine.pending(roomId: "r", threadRootId: isReply ? root.id : nil).map(\.body) == ["mine"])
        #expect(!phone.engine.hasUnsent)
        try phone.relaunch()
        #expect(phone.engine.outbox.map(\.body) == ["mine"])
        phone.api.offline = false
        #expect(await phone.engine.refresh())
        #expect(phone.engine.outbox.isEmpty)
        #expect(sent == 1 && phone.api.sent.count == 1)
        try matches(phone, "r")
    }

    @Test func aThreadReadDuringARecountStaysRead() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "ada", "root")
        for index in 0..<50 { try server.post("r", by: "sam", "m\(index)") }
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.load == .ready && server.listeners["ada"] != nil }
        #expect(await phone.engine.loadOlder("r"))
        var hasRead = false
        phone.api.beforeAnswer = { [api = phone.api, engine = phone.engine] what in
            guard what == "older" else { return }
            api.beforeAnswer = nil
            await MainActor.run { engine.markRead(RoomRead(roomId: "r", threadRootId: root.id, seq: engine.room("r")!.lastSeq)); hasRead = true }
        }
        try server.post("r", by: "sam", "reply", root: root.id)
        try await until("the answer") { hasRead && phone.engine.root(root.id, in: "r")?.replyCount == 1 }
        for _ in 0..<40 {
            #expect(phone.engine.root(root.id, in: "r")?.newReplies == 0)
            try await Task.sleep(for: .milliseconds(25))
        }
    }

    @Test func aRefusalHoldsTheRestUntilThePersonDecides() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        var heard: [RoomsEngine.Delivery] = []
        phone.engine.onDelivery = { heard.append($1) }
        #expect(await phone.engine.refresh())
        phone.engine.send(roomId: "r", threadRootId: nil, body: "bad", files: [OutboxFile(name: "a.jpg", sizeBytes: 1, mime: "image/jpeg", localName: "missing.jpg")])
        phone.engine.send(roomId: "r", threadRootId: nil, body: "good", files: [])
        try await until("failed") { phone.engine.outbox.first?.isFailed == true }
        try await Task.sleep(for: .milliseconds(30))
        #expect(server.messages["r"]!.isEmpty)
        phone.engine.discard(phone.engine.outbox[0].id)
        try await until("good") { server.messages["r"]!.map(\.body) == ["good"] && !phone.engine.hasUnsent }
        #expect(heard == [.failed(code: "file_missing"), .sent])
    }

    @Test func anOldUploadIsMadeAgainBeforeItIsSent() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        var old = try withFile(phone)
        old.phase = .created(fileId: "old")
        old.placedAt = Date().addingTimeInterval(-21 * 3600)
        phone.engine.send(roomId: "r", threadRootId: nil, body: "pic", files: [old])
        try await until("sent") { !phone.engine.hasUnsent }
        #expect(phone.engine.room("r")?.messages.first?.files.first?.id != "old")
        #expect(server.uploads["old"] == nil)
    }

    func withFile(_ phone: Phone) throws -> OutboxFile {
        let file = OutboxFile(name: "a.jpg", sizeBytes: 3, mime: "image/jpeg", localName: "\(UUID().uuidString).jpg")
        try Data("abc".utf8).write(to: phone.engine.localCopy(file))
        return file
    }

    @Test func aLostUploadAnswerDoesNotUploadAgain() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        let file = try withFile(phone)
        phone.api.loseAnswers = 1
        phone.engine.send(roomId: "r", threadRootId: nil, body: "", files: [file])
        try await until("sent") { !phone.engine.hasUnsent }
        #expect(server.uploads.count == 1)
        #expect(phone.engine.room("r")?.messages.first?.files.count == 1)
        #expect(!FileManager.default.fileExists(atPath: phone.engine.localCopy(file).path))
    }

    @Test func anUploadTheServerDeletedIsMadeAgain() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        let file = try withFile(phone)
        phone.api.beforeAnswer = { [api = phone.api] what in
            guard what == "put" else { return }
            api.offline = true
        }
        phone.engine.send(roomId: "r", threadRootId: nil, body: "pic", files: [file])
        try await until("offline") { phone.engine.isOffline }
        server.locked { server.uploads = [:] }
        phone.api.beforeAnswer = nil
        phone.api.offline = false
        try await until("sent") { !phone.engine.hasUnsent }
        #expect(server.messages["r"]!.count == 1)
    }

    @Test func draftsSurviveAndSendingClearsThem() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        phone.engine.save(draft: Draft(text: "half a thou"), place: "r")
        try phone.relaunch()
        #expect(phone.engine.draft("r").text == "half a thou")
        phone.engine.send(roomId: "r", threadRootId: nil, body: "half a thought", files: [])
        try phone.relaunch()
        #expect(phone.engine.draft("r").isEmpty)
    }

    @Test func anEditWhoseAnswerIsLostShowsTheServersText() async throws {
        let server = FakeServer(); server.addRoom("r")
        let mine = try server.post("r", by: "ada", "before")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        phone.api.loseAnswers = 1
        #expect(await phone.engine.edit(phone.engine.room("r")!.messages[0], body: "after") == false)
        try await until("confirmed") { phone.engine.edits[mine.id] == nil }
        #expect(phone.bodies("r") == ["after"])
        phone.api.offline = true
        #expect(await phone.engine.edit(phone.engine.room("r")!.messages[0], body: "offline") == false)
        #expect(phone.bodies("r") == ["after"])
        #expect(phone.engine.edits[mine.id]?.problem != nil)
        try phone.relaunch()
        #expect(phone.engine.edits[mine.id]?.text == "offline")
    }

    @Test func editsOfOneMessageAreSavedInOrder() async throws {
        let server = FakeServer(); server.addRoom("r")
        let mine = try server.post("r", by: "ada", "before")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        var isHeld = true
        phone.api.beforeAnswer = { what in
            guard what == "edit", isHeld else { return }
            while isHeld { try? await Task.sleep(for: .milliseconds(2)) }
            phone.api.offline = true
        }
        let message = phone.engine.room("r")!.messages[0]
        async let first = phone.engine.edit(message, body: "first")
        try await until("the first is on its way") { server.messages["r"]![0].body == "first" }
        async let second = phone.engine.edit(message, body: "second")
        try await until("the second waits") { phone.engine.edits[mine.id]?.text == "second" }
        isHeld = false
        _ = await (first, second)
        #expect(phone.engine.edits[mine.id]?.text == "second")
        #expect(phone.engine.edits[mine.id]?.problem != nil)
    }

    @Test func aRoomLostDuringARepairDoesNotComeBack() async throws {
        let server = FakeServer(); server.addRoom("r")
        for index in 0..<90 { try server.post("r", by: "sam", "\(index)") }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        #expect(await phone.engine.loadOlder("r"))
        try server.post("r", by: "sam", "missed")
        var removed = false
        phone.api.beforeAnswer = { what in
            guard what == "older", !removed else { return }
            removed = true
            server.locked { server.rooms["r"] = nil }
            await phone.engine.drop("r")
        }
        phone.engine.repair("r")
        try await until("removed") { removed }
        try await Task.sleep(for: .milliseconds(50))
        #expect(phone.engine.room("r") == nil)
        try phone.relaunch()
        #expect(phone.engine.room("r") == nil)
    }

    @Test func aFullThreadTakesNoMoreReplies() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "sam", "root")
        for index in 0..<500 { try server.post("r", by: "sam", "\(index)", root: root.id) }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        #expect(await phone.engine.openThread(rootId: root.id, roomId: "r"))
        #expect(phone.engine.threadIsFull(root.id, in: "r"))
        phone.engine.send(roomId: "r", threadRootId: root.id, body: "one too many", files: [])
        try await until("refused") { phone.engine.outbox.first?.isFailed == true }
        #expect(phone.api.sent.isEmpty)
    }

    @Test func aThreadFilledWhileAReplyWaitedTakesNoMore() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "sam", "root")
        for index in 0..<450 { try server.post("r", by: "sam", "\(index)", root: root.id) }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        #expect(await phone.engine.openThread(rootId: root.id, roomId: "r"))
        for index in 450..<500 { try server.post("r", by: "sam", "\(index)", root: root.id) }
        phone.engine.send(roomId: "r", threadRootId: root.id, body: "one too many", files: [])
        try await until("refused") { phone.engine.outbox.first?.isFailed == true }
        #expect(phone.api.sent.isEmpty)
    }

    @Test func nothingIsSentUntilTheWorkspaceIsConfirmed() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        phone.engine.maySend = false
        #expect(await phone.engine.refresh())
        phone.engine.send(roomId: "r", threadRootId: nil, body: "wait", files: [])
        try await Task.sleep(for: .milliseconds(60))
        #expect(phone.api.sent.isEmpty && phone.engine.outbox.count == 1)
        phone.engine.maySend = true
        try await until("sent") { phone.engine.outbox.isEmpty }
        #expect(phone.bodies("r") == ["wait"])
    }

    @Test func aRefusedMessageGoesBackAboveTheNewerDraft() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        let file = try withFile(phone)
        // The bytes are gone, so the server can never get the file.
        phone.engine.deleteFiles([file])
        phone.engine.send(roomId: "r", threadRootId: nil, body: "first", files: [file])
        phone.engine.send(roomId: "r", threadRootId: nil, body: "second", files: [])
        try await until("refused") { phone.engine.outbox.first?.isFailed == true }
        phone.engine.keep(draft: Draft(text: "newer"), place: "r")
        #expect(phone.engine.editAgain(phone.engine.outbox[0].id) == "r")
        #expect(phone.engine.draft("r").text == "first\nnewer")
        #expect(phone.engine.draft("r").files.map(\.id) == [file.id])
        try await until("the one behind it goes") { phone.engine.outbox.isEmpty }
        #expect(phone.bodies("r") == ["second"])
        try phone.relaunch()
        #expect(phone.engine.draft("r").text == "first\nnewer")
    }

    @Test func filesBeingPreparedCountForTheLimit() throws {
        let phone = try Phone(FakeServer())
        #expect(phone.engine.reserve(1, in: "r"))
        #expect(!phone.engine.reserve(10, in: "r"))
        #expect(phone.engine.reserve(9, in: "r"))
        phone.engine.release(10, in: "r")
        #expect(phone.engine.reserve(10, in: "r"))
    }

    @Test func aClosedThreadKeepsOnlyWhatAWaitingReplyNeeds() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "sam", "root")
        for index in 0..<20 { try server.post("r", by: "sam", "\(index)", root: root.id) }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        #expect(await phone.engine.openThread(rootId: root.id, roomId: "r"))
        phone.engine.maySend = false
        phone.engine.send(roomId: "r", threadRootId: root.id, body: "mine", files: [])
        phone.engine.closeThread(rootId: root.id)
        #expect(phone.engine.thread(root.id)?.replies.isEmpty == true)
        phone.engine.maySend = true
        try await until("sent") { phone.engine.outbox.isEmpty }
        #expect(phone.engine.thread(root.id) == nil)
        #expect(await phone.engine.openThread(rootId: root.id, roomId: "r"))
        #expect(phone.engine.thread(root.id)?.replies.count == 21)
    }

    @Test func anUpdateOfTheSavedCopyKeepsWhatIsNotSent() throws {
        let folder = scratchFolder(), old = try LocalStore(folder: folder)
        try old.save(["m": RoomsEngine.EditAttempt(text: "new words")], key: "edits")
        try old.save([HomeEngine.Waiting(id: "i", text: "hi")], key: "home-waiting")
        try old.save("copy", key: "home")
        old.close()
        let new = try LocalStore(folder: folder, copyVersion: LocalStore.copyVersion + 1)
        #expect(new.value([String: RoomsEngine.EditAttempt].self, key: "edits")?["m"]?.text == "new words")
        #expect(new.value([HomeEngine.Waiting].self, key: "home-waiting")?.first?.text == "hi")
        #expect(new.value(String.self, key: "home") == nil)
    }

    @Test func readsAreKeptUntilTheServerHasThem() async throws {
        let server = FakeServer(); server.addRoom("r")
        for index in 0..<5 { try server.post("r", by: "sam", "m\(index)") }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        #expect(phone.engine.room("r")?.unread == 5)
        phone.api.offline = true
        phone.engine.markRead(RoomRead(roomId: "r", seq: 5))
        #expect(phone.engine.room("r")?.unread == 0)
        try phone.relaunch()
        phone.api.offline = false
        #expect(await phone.engine.refresh())
        #expect(phone.engine.room("r")?.unread == 0)
        try await until("saved") { server.seen["ada"]?["r"] == 5 }
    }

    @Test func aReadElsewhereWithMoreUnreadThanIsLoadedAsksTheServer() async throws {
        let server = FakeServer(); server.addRoom("r")
        for index in 0..<100 { try server.post("r", by: "sam", "m\(index)") }
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.room("r")?.unread == 100 && server.listeners["ada"] != nil }
        server.markRead([RoomRead(roomId: "r", seq: 10)], for: "ada")
        try await until("count") { phone.engine.room("r")?.unread == 90 }
    }

    @Test func aRoomThePersonLostDisappearsAndAnOldListCannotRemoveANewOne() async throws {
        let server = FakeServer(); server.addRoom("r"); server.addRoom("gone")
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        server.locked { server.rooms["gone"] = nil }
        phone.api.beforeAnswer = { [api = phone.api, engine = phone.engine] what in
            guard what == "list" else { return }
            api.beforeAnswer = nil
            _ = try? await engine.create(CreateRoomInput(kind: .channel, name: "new", memberIds: []))
        }
        #expect(await phone.engine.refresh())
        #expect(phone.engine.room("gone") == nil)
        #expect(phone.engine.rooms.contains { $0.name == "new" })
        try phone.relaunch()
        #expect(phone.engine.room("gone") == nil)
    }

    @Test func aLongThreadSaysItIsNotComplete() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "ada", "root")
        for index in 0..<500 { try server.post("r", by: "sam", "\(index)", root: root.id) }
        let phone = try Phone(server)
        #expect(await phone.engine.refresh())
        #expect(await phone.engine.openThread(rootId: root.id, roomId: "r"))
        #expect(phone.engine.threadIsComplete(root.id))
        try server.post("r", by: "sam", "501", root: root.id)
        #expect(await phone.engine.refresh())
        #expect(await phone.engine.openThread(rootId: root.id, roomId: "r"))
        #expect(phone.engine.threadIsTooLong(root.id))
    }

    @Test func aReplyToAnOldMessageIsCountedOnce() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "ada", "root")
        for index in 0..<60 { try server.post("r", by: "sam", "m\(index)") }
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.load == .ready && server.listeners["ada"] != nil }
        // The reply is in the page before the phone hears about it.
        let listener = server.listeners["ada"]!
        var late: [Signal] = []
        server.locked { server.listeners["ada"] = { late.append($0) } }
        try server.post("r", by: "sam", "reply", root: root.id)
        #expect(await phone.engine.loadOlder("r"))
        late.forEach(listener)
        try await until("change") { phone.engine.room("r")?.lastChangeSeq == 62 }
        try await Task.sleep(for: .milliseconds(30))
        #expect(phone.engine.root(root.id, in: "r")?.replyCount == 1)
        #expect(phone.engine.root(root.id, in: "r")?.newReplies == 1)
    }

    @Test func aReadFromAnotherDeviceIsNotUndoneByAnOldAnswer() async throws {
        let server = FakeServer(); server.addRoom("r")
        let root = try server.post("r", by: "ada", "root")
        try server.post("r", by: "sam", "reply", root: root.id)
        let phone = try Phone(server)
        phone.engine.start()
        try await until("load") { phone.engine.room("r")?.hasThreadNews == true && server.listeners["ada"] != nil }
        phone.api.beforeAnswer = { [api = phone.api] what in
            guard what == "list" else { return }
            api.beforeAnswer = nil
            server.markRead([RoomRead(roomId: "r", threadRootId: root.id, seq: 2)], for: "ada")
            try? await Task.sleep(for: .milliseconds(20))
        }
        #expect(await phone.engine.refresh())
        try await Task.sleep(for: .milliseconds(30))
        #expect(phone.engine.room("r")?.hasThreadNews == false)
        #expect(phone.engine.room("r")?.messages.first?.newReplies == 0)
    }

    @Test func nothingIsWrittenAfterSignOut() async throws {
        let server = FakeServer(); server.addRoom("r")
        let phone = try Phone(server)
        phone.api.beforeAnswer = { [engine = phone.engine] _ in await engine.stop() }
        #expect(await phone.engine.refresh() == false)
        #expect(phone.engine.rooms.isEmpty)
        #expect(try LocalStore(folder: phone.folder).load().rooms.isEmpty)
    }

    /// Two people write, edit, reply and read at random while one loses the connection now and then. Both must end the same as the server.
    @Test(arguments: 1...12) func phonesAgreeAfterRandomUse(seed: UInt64) async throws {
        struct Random: RandomNumberGenerator { var state: UInt64; mutating func next() -> UInt64 { state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407; return state ^ (state >> 29) } }
        var random = Random(state: seed)
        let server = FakeServer(); server.addRoom("r"); server.addRoom("s")
        let phones = [try Phone(server, "ada"), try Phone(server, "sam")]
        phones.forEach { $0.engine.start() }
        try await until("load") { phones.allSatisfy { $0.engine.load == .ready } }
        for step in 0..<160 {
            let phone = phones.randomElement(using: &random)!
            let room = ["r", "s"].randomElement(using: &random)!
            let messages = phone.engine.room(room)?.messages ?? []
            switch Int.random(in: 0..<12, using: &random) {
            case 0...4: phone.engine.send(roomId: room, threadRootId: nil, body: "\(phone.person) \(step)", files: [])
            case 5, 6: if let root = messages.randomElement(using: &random) { phone.engine.send(roomId: room, threadRootId: root.id, body: "reply \(step)", files: []) }
            case 7: if let own = messages.filter({ $0.isOwn(phone.person) }).randomElement(using: &random) { _ = await phone.engine.edit(own, body: "edit \(step)") }
            case 8: if let last = phone.engine.room(room)?.lastSeq, last > 0 { phone.engine.markRead(RoomRead(roomId: room, seq: Int.random(in: 1...last, using: &random))) }
            case 9: phones[0].api.offline.toggle(); if phones[0].api.offline { server.deaf = ["ada"] } else { server.deaf = [] }
            case 10: phone.api.loseAnswers = 1
            default: _ = await phone.engine.loadOlder(room)
            }
            if step % 7 == 0 { try await Task.sleep(for: .milliseconds(1)) }
        }
        phones[0].api.offline = false
        server.deaf = []
        phones.forEach { $0.api.loseAnswers = 0 }
        phones.forEach { $0.engine.networkReturned() }
        try await until("outboxes") { phones.allSatisfy { $0.engine.outbox.isEmpty } }
        for phone in phones {
            phone.engine.flushReads()
            try await Task.sleep(for: .milliseconds(30))
            #expect(await phone.engine.refresh())
        }
        try await Task.sleep(for: .milliseconds(30))
        for phone in phones { for room in ["r", "s"] { try matches(phone, room) } }
        let ids = server.messages.values.flatMap { $0 }.map(\.id)
        #expect(Set(ids).count == ids.count)
    }
}
