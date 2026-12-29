import Foundation
import Testing
@testable import DraftKit

/// Answers requests from a script, and remembers what was asked.
final class ScriptedTransport: HTTPTransport, @unchecked Sendable {
    var requests: [(method: String, path: String, body: JSONValue?)] = []
    var handler: (String, String, JSONValue?) throws -> (Int, String)
    private let lock = NSLock()
    init(_ handler: @escaping (String, String, JSONValue?) throws -> (Int, String)) { self.handler = handler }
    func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        let body = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
        let path = request.url!.path() + (request.url!.query().map { "?\($0)" } ?? "")
        let (status, text) = try lock.withLock { requests.append((request.httpMethod!, path, body)); return try handler(request.httpMethod!, path, body) }
        return (Data(text.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

func event(_ seq: Int, _ kind: String, _ payload: [String: JSONValue]) -> SessionEvent {
    SessionEvent(seq: seq, kind: kind, payload: .object(payload), createdAt: Date(timeIntervalSince1970: 0))
}

@MainActor
struct HomeTests {
    func api(_ transport: ScriptedTransport) -> WorkspaceAPI {
        WorkspaceAPI(client: APIClient(baseURL: URL(string: "https://api.test")!, transport: transport, token: { _ in "t" }), workspaceId: "w")
    }

    @Test func aTranscriptShowsWordsAndOneLineForSteps() {
        let items = Transcript.items([
            event(1, "user_message", ["text": "[Ana via Draft #1a2b3c4d] hello\n[Attached: /tmp/x.png]"]),
            event(2, "tool_use", ["name": "context.read"]), event(3, "tool_result", ["is_error": true]), event(4, "tool_use", ["name": "rooms.list"]),
            event(5, "tool_use", ["name": "hidden", "agent_id": "sub"]),
            event(6, "assistant_text", ["text": "Hi Ana"]), event(7, "turn_settled", [:]),
        ])
        #expect(items == [
            .person(seq: 1, author: "Ana", text: "hello", at: Date(timeIntervalSince1970: 0)),
            .steps(seq: 2, names: ["context.read", "rooms.list"], failed: 1),
            .agent(seq: 6, text: "Hi Ana", at: Date(timeIntervalSince1970: 0)),
        ])
    }

    @Test func aLostAnswerToAMessageIsTriedAgainWithTheSameId() async throws {
        var inputs: [String] = []
        var answers = 0
        let transport = ScriptedTransport { method, path, body in
            if path.hasSuffix("/home/session") { return (200, #"{"ok":true,"can_reply":true,"session":{"id":"s","model":null}}"#) }
            if path.hasSuffix("/home/models") { return (200, #"{"models":[]}"#) }
            if method == "POST", path.hasSuffix("/inputs") {
                inputs.append(body!["clientInputId"]!.string!)
                answers += 1
                return answers == 1 ? (502, "") : (200, "{}")
            }
            return (200, #"{"page":{"events":[],"dependencies":[],"before":null,"hasOlder":false,"hasNewer":false,"through":0,"readThrough":0},"snapshot":{"session":{"id":"s","status":"live","last_seq":0,"revision":1},"inputs":[],"approvals":[]}}"#)
        }
        let engine = HomeEngine(api: api(transport), store: try LocalStore(folder: scratchFolder()), signals: nil)
        await engine.reload()
        engine.send("hi")
        try await until("problem") { engine.waiting.first?.problem != nil }
        await engine.retry(engine.waiting[0].id)
        try await until("accepted") { engine.waiting.first?.isAccepted == true }
        #expect(inputs.count == 2 && Set(inputs).count == 1)
    }

    @Test func aMessageDraftAlreadyHasIsNotOfferedAgain() async throws {
        var input = ""
        let transport = ScriptedTransport { method, path, body in
            if path.hasSuffix("/home/session") { return (200, #"{"ok":true,"can_reply":true,"session":{"id":"s","model":null}}"#) }
            if path.hasSuffix("/home/models") { return (200, #"{"models":[]}"#) }
            if method == "POST", path.hasSuffix("/inputs") { input = body!["clientInputId"]!.string!; return (502, "") }
            let events = input.isEmpty ? "" : #"{"seq":1,"kind":"user_message","payload":{"text":"[Ada via Draft #\#(input.prefix(8))] hi"},"created_at":"2026-01-01T00:00:00Z"}"#
            return (200, #"{"page":{"events":[\#(events)],"dependencies":[],"before":null,"hasOlder":false,"hasNewer":false,"through":1,"readThrough":0},"snapshot":{"session":{"id":"s","status":"live","last_seq":1,"revision":1},"inputs":[],"approvals":[]}}"#)
        }
        let engine = HomeEngine(api: api(transport), store: try LocalStore(folder: scratchFolder()), signals: nil)
        await engine.reload()
        engine.send("hi")
        try await until("problem") { engine.waiting.first?.problem != nil }
        #expect(engine.hasUnsent)
        await engine.reload()
        #expect(engine.waiting.isEmpty)
        #expect(engine.items.count == 1)
        #expect(engine.hasNews)
        engine.markSeen()
        #expect(!engine.hasNews)
    }

    @Test func aLostRetryKeepsTheWordsUntilThePersonDecides() async throws {
        var listed = #"[{"id":"i1","text":"hi","state":"failed","mine":true,"created_at":"2026-01-01T00:00:00Z"}]"#
        var sent: [String] = []
        let transport = ScriptedTransport { method, path, body in
            if path.hasSuffix("/home/session") { return (200, #"{"ok":true,"can_reply":true,"session":{"id":"s","model":null}}"#) }
            if path.hasSuffix("/home/models") { return (200, #"{"models":[]}"#) }
            // The server hid the first message, and then failed.
            if method == "POST", path.hasSuffix("/inputs/i1") { listed = "[]"; return (500, "") }
            if method == "POST", path.hasSuffix("/inputs") { sent.append(body!["clientInputId"]!.string!); return (200, "{}") }
            return (200, #"{"page":{"events":[],"dependencies":[],"before":null,"hasOlder":false,"hasNewer":false,"through":0,"readThrough":0},"snapshot":{"session":{"id":"s","status":"live","last_seq":0,"revision":1},"inputs":\#(listed),"approvals":[]}}"#)
        }
        let folder = scratchFolder()
        let engine = HomeEngine(api: api(transport), store: try LocalStore(folder: folder), signals: nil)
        await engine.reload()
        #expect(engine.waiting.first?.problem == "Not sent")
        await engine.retry("i1")
        for _ in 0..<3 { await engine.reload() }
        #expect(engine.waiting.first?.isRetryLost == true)
        let again = HomeEngine(api: api(transport), store: try LocalStore(folder: folder), signals: nil)
        await again.reload()
        #expect(again.waiting.first?.text == "hi")
        await again.retry("i1")
        try await until("sent as new") { sent.count == 1 }
        #expect(sent[0] != "i1")
    }

    @Test func deletingAMessageDraftMayHaveCancelsItThere() async throws {
        var actions: [String] = []
        let transport = ScriptedTransport { method, path, body in
            if path.hasSuffix("/home/session") { return (200, #"{"ok":true,"can_reply":true,"session":{"id":"s","model":null}}"#) }
            if path.hasSuffix("/home/models") { return (200, #"{"models":[]}"#) }
            if method == "POST", path.hasSuffix("/inputs") { return (502, "") }
            if method == "POST" { actions.append(body!["action"]!.string!); return actions.count == 1 ? (500, "") : (200, "{}") }
            return (200, #"{"page":{"events":[],"dependencies":[],"before":null,"hasOlder":false,"hasNewer":false,"through":0,"readThrough":0},"snapshot":{"session":{"id":"s","status":"live","last_seq":0,"revision":1},"inputs":[],"approvals":[]}}"#)
        }
        let engine = HomeEngine(api: api(transport), store: try LocalStore(folder: scratchFolder()), signals: nil)
        await engine.reload()
        engine.send("hi")
        try await until("problem") { engine.waiting.first?.problem != nil }
        await #expect(throws: APIError.self) { try await engine.discard(engine.waiting[0].id) }
        #expect(engine.waiting.count == 1)
        try await engine.discard(engine.waiting[0].id)
        #expect(engine.waiting.isEmpty && actions == ["cancel", "cancel"])
    }

    @Test func aMessageToAnEndedThreadWaitsForThePerson() async throws {
        var session = "s1", sent: [String] = []
        let transport = ScriptedTransport { method, path, body in
            if path.hasSuffix("/home/session") { return (200, #"{"ok":true,"can_reply":true,"session":{"id":"\#(session)","model":null}}"#) }
            if path.hasSuffix("/home/models") { return (200, #"{"models":[]}"#) }
            if method == "POST", path.contains("/s1/") { session = "s2"; return (409, #"{"error":"session_ended"}"#) }
            if method == "POST" { sent.append(path); return (200, "{}") }
            return (200, #"{"page":{"events":[],"dependencies":[],"before":null,"hasOlder":false,"hasNewer":false,"through":0,"readThrough":0},"snapshot":{"session":{"id":"\#(session)","status":"live","last_seq":0,"revision":1},"inputs":[],"approvals":[]}}"#)
        }
        let engine = HomeEngine(api: api(transport), store: try LocalStore(folder: scratchFolder()), signals: nil)
        await engine.reload()
        engine.send("hi")
        try await until("the new thread") { engine.sessionId == "s2" }
        #expect(engine.waiting.first?.isRetryLost == true && engine.waiting.first?.mayHaveArrived == false && sent.isEmpty)
        await engine.retry(engine.waiting[0].id)
        try await until("sent there") { sent.count == 1 }
        #expect(sent[0].contains("/s2/"))
    }

    @Test func needsYouButtonsFollowTheKind() throws {
        func row(_ json: String) throws -> NeedsYouRow { try DraftJSON.decoder.decode(NeedsYouRow.self, from: Data(json.utf8)) }
        func note(_ type: String, _ ref: String = "null", _ id: String = "null") throws -> [NeedsYouRow.Action] {
            try row(#"{"kind":"notification","id":"n","createdAt":"2026-01-01T00:00:00Z","notification":{"id":"n","type":"\#(type)","subject":"s","text":"","refType":\#(ref),"refId":\#(id)}}"#).actions
        }
        #expect(try note("todo_routed") == [.done, .notMine])
        #expect(try note("question") == [.answer])
        #expect(try note("identity_proposed", "\"person\"", "\"p\"") == [.approvePerson("p"), .rejectPerson("p")])
        #expect(try note("run_failed", "\"agent_run\"", "\"r\"") == [.openRun("r"), .done])
        #expect(try note("connection_attention", "\"credential\"") == [.openConnections])
        #expect(try row(#"{"kind":"input_request","id":"i","runId":"r","question":"?","createdAt":"2026-01-01T00:00:00Z"}"#).actions.isEmpty)
    }

    @Test func aToolsOwnNoIsARefusalWithItsWords() async throws {
        let transport = ScriptedTransport { _, _, _ in (200, #"{"status":"refused","code":"already_acted","message":"Already handled."}"#) }
        await #expect(throws: APIError.refused(code: "already_acted", status: 400, message: "Already handled.", field: nil)) { try await api(transport).notification("n", "done") }
    }

    @Test func aNewRoutineAsksForNoAccess() async throws {
        let body = try JSONDecoder().decode(JSONValue.self, from: DraftJSON.encoder.encode(NewRoutine(requestId: "r", title: "t", prompt: "p", harness: "claude", model: nil, when: .schedule(.init(preset: "daily", time: "09:00", timezone: "UTC")))))
        for field in ["canNotify", "canReadGmail", "canEditDrive", "canUseCalendar"] { #expect(body[field]?.bool == false) }
        #expect(body["builtInTools"]?.array == [])
        #expect(body["requestId"]?.string == "r")
        #expect(body["when"]?["schedule"]?["preset"]?.string == "daily")
    }

    @Test func aRoutineOnTriggersTurnsItsScheduleOff() throws {
        let body = try JSONDecoder().decode(JSONValue.self, from: DraftJSON.encoder.encode(NewRoutine(requestId: "r", title: "t", prompt: "p", harness: "claude", model: nil, when: .events(["github.push"]))))
        #expect(body["when"] == .object(["schedule": .null, "events": .array([.string("github.push")])]))
    }

    @Test func anEditSendsOnlyWhatChangedInTheStart() throws {
        let nine = RoutineStart.schedule(.init(preset: "daily", time: "09:00", timezone: "UTC")), noon = RoutineStart.schedule(.init(preset: "daily", time: "12:00", timezone: "UTC"))
        #expect(try nine.change(from: nine, oldEvents: []) == nil)
        #expect(try nine.change(from: nine, oldEvents: ["github.push"]) == nil)
        #expect(try noon.change(from: nine, oldEvents: [])?["schedule"]?["time"]?.string == "12:00")
        #expect(try RoutineStart.events(["github.push"]).change(from: nine, oldEvents: []) == .object(["schedule": .null, "events": .array([.string("github.push")])]))
        #expect(try RoutineStart.events([]).change(from: .events(["github.push"]), oldEvents: ["github.push"]) == .object(["events": .array([])]))
        let back = try #require(try nine.change(from: .events(["github.push"]), oldEvents: ["github.push"]))
        #expect(back["events"]?.array == [] && back["schedule"]?["preset"]?.string == "daily")
    }

    @Test func aTriggerNeedsItsConnectionUnlessItIsPicked() {
        #expect(RoutineTriggers.offered(connected: nil, picked: []).triggers == RoutineTriggers.all)
        let some = RoutineTriggers.offered(connected: ["github"], picked: ["linear.issue_created"])
        #expect(some.triggers.map(\.provider) == ["github", "github", "github", "linear"])
        #expect(some.missing == ["Fireflies", "Granola", "Linear"])
    }

    @Test func aLostOrUnreadableAnswerMayHaveSaved() {
        #expect(APIError.unreadable.mayHaveSaved && APIError.unclear(status: 502).mayHaveSaved)
        #expect(!APIError.offline.mayHaveSaved && !APIError.refused(code: "x", status: 400, message: nil, field: nil).mayHaveSaved)
    }

    @Test func aRunsPageSaysWhatEachToolWorkedOn() throws {
        let events = try DraftJSON.decoder.decode([SessionEvent].self, from: Data(#"""
        [{"seq":1,"kind":"tool_use","payload":{"name":"Bash","input":{"command":"ls\n  -la"}},"created_at":"2026-12-29T09:00:00Z"},
         {"seq":2,"kind":"tool_use","payload":{"name":"Read","input":{"file_path":"a.md","limit":3}},"created_at":"2026-12-29T09:00:00Z"},
         {"seq":3,"kind":"tool_use","payload":{"name":"List","input":{}},"created_at":"2026-12-29T09:00:00Z"}]
        """#.utf8))
        guard case .steps(_, let names, _)? = Transcript.items(events, showsSubjects: true).first else { Issue.record("no steps"); return }
        #expect(names == ["Bash: ls -la", "Read: a.md", "List"])
        guard case .steps(_, let plain, _)? = Transcript.items(events).first else { Issue.record("no steps"); return }
        #expect(plain == ["Bash", "Read", "List"])
    }

    @Test func aRunSaysHowItEnded() {
        let run: (String) -> ActivityRun = { ActivityRun(id: "r", kind: "routine", sessionId: "s", routineTitle: "Late", status: $0, createdAt: .now) }
        #expect(RunRecord(run("cancelled")).status == "Cancelled" && RunRecord(run("cancelled")).state == .failed)
        #expect(RunRecord(run("running")).status == "In progress" && RunRecord(run("succeeded")).status == "Completed")
        let skipped = RunRecord(Routine.Run(id: "s", status: "skipped", startedAt: .now, endedAt: .now, skipReason: "Busy"), of: "Late")
        #expect(skipped.status == "Skipped" && skipped.result == "Busy" && skipped.sessionId == "s" && skipped.title == "Late")
    }

    @Test func aDisabledPersonIsStoppedFirst() {
        var person = Identity(id: "a", email: "a@b.c", organizationId: "o", status: "disabled", onboardingCompletedAt: "x", workspaceId: "w")
        #expect(person.access == .disabled)
        person.status = "active"
        #expect(person.access == .ready(workspaceId: "w"))
        person.onboardingCompletedAt = nil
        #expect(person.access == .joinUnfinished)
    }

    @Test func anExpiredTokenIsRefreshedOnceAndThenEndsTheSignIn() async throws {
        final class Box: @unchecked Sendable { var asks: [Bool] = []; var ended = 0 }
        let box = Box()
        let transport = ScriptedTransport { _, _, _ in (401, "{}") }
        let client = APIClient(baseURL: URL(string: "https://api.test")!, transport: transport, token: { box.asks.append($0); return "t" }, onProblem: { _ in box.ended += 1 })
        await #expect(throws: APIError.signedOut) { try await client.run("GET", "/whoami") }
        #expect(box.asks == [false, true])
        #expect(box.ended == 1)
    }

    @Test func aCursorWithAnOffsetSurvivesTheQuery() async throws {
        let transport = ScriptedTransport { _, _, _ in (200, #"{"runs":[],"nextCursor":null}"#) }
        _ = try await api(transport).activity(before: "2026-01-01T00:00:00+00:00|x", mine: true)
        #expect(transport.requests[0].path.contains("%2B00:00"))
    }
}
