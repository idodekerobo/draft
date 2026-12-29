import Foundation

/// Everything outside Rooms, for one workspace: Home, Needs you, and the More tab.
public final class WorkspaceAPI: Sendable {
    public let client: APIClient
    public let workspaceId: String
    private var base: String { "/workspaces/\(workspaceId)" }

    public init(client: APIClient, workspaceId: String) { self.client = client; self.workspaceId = workspaceId }

    // MARK: Tools

    private struct Envelope<Output: Decodable>: Decodable { let status: String?; let output: Output?; let code: String?; let message: String?; let error: String? }

    /// Calls one of Draft's tools as the signed-in person. The tool's own "no" becomes a refusal with its code and words.
    public func tool<Output: Decodable>(_ name: String, _ input: [String: JSONValue] = [:]) async throws -> Output {
        let answer: Envelope<Output> = try await client.call("POST", "\(base)/tools/\(name)", body: input)
        if let output = answer.output { return output }
        throw APIError.refused(code: answer.code ?? answer.error ?? "tool_error", status: 400, message: answer.message, field: nil)
    }

    // MARK: Home

    public func homeSession() async throws -> HomeSession { try await client.get("\(base)/home/session") }
    private struct Models: Decodable { let models: [HomeModel] }
    public func homeModels() async throws -> [HomeModel] { (try await client.get("\(base)/home/models") as Models).models }

    public func view(session: String, after: Int? = nil, before: Int? = nil, through: Int? = nil, state: Bool = true) async throws -> SessionView {
        var query = ["state": state ? "true" : "false"]
        if let after { query["after"] = String(after) }
        if let before { query["before"] = String(before) }
        if let through { query["through"] = String(through) }
        return try await client.get("\(base)/live-sessions/\(session)/view", query: query)
    }

    public func send(session: String, text: String, inputId: String) async throws {
        try await client.run("POST", "\(base)/live-sessions/\(session)/inputs", body: ["text": text, "clientInputId": inputId])
    }
    public func act(session: String, input: String, action: String) async throws {
        try await client.run("POST", "\(base)/live-sessions/\(session)/inputs/\(input)", body: ["action": action])
    }
    /// Stops the reply that is running. Waiting messages stay, so none is ever pulled back or lost.
    public func stop(session: String) async throws -> String {
        (try await client.call("POST", "\(base)/live-sessions/\(session)/stop", body: ["keepQueued": true]) as Stop).stopId
    }
    private struct Stop: Decodable { let stopId: String }
    public func setModel(session: String, model: String) async throws {
        try await client.run("POST", "\(base)/live-sessions/\(session)/mode", body: ["model": model])
    }
    public func decide(session: String, request: String, allow: Bool, answers: [String: JSONValue]? = nil, message: String? = nil) async throws {
        var body: [String: JSONValue] = ["decision": .string(allow ? "allow" : "deny")]
        if let answers { body["answers"] = .object(answers) }
        if let message, !message.isEmpty { body["message"] = .string(message) }
        let id = request.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-_."))) ?? request
        try await client.run("POST", "\(base)/live-sessions/\(session)/approvals/\(id)/decision", body: body)
    }

    // MARK: Needs you

    public func needsYou() async throws -> NeedsYou { try await tool("home.needs_you") }
    public func notification(_ id: String, _ action: String) async throws {
        let _: JSONValue = try await tool("notifications.respond", ["notificationId": .string(id), "action": .string(action)])
    }
    public func answer(notification id: String, text: String) async throws {
        let _: JSONValue = try await tool("notifications.respond", ["notificationId": .string(id), "action": .string("answer"), "message": .string(text)])
    }
    public func decide(person id: String, approve: Bool) async throws {
        let _: JSONValue = try await tool(approve ? "people.approve" : "people.reject", ["personId": .string(id)])
    }

    // MARK: Routines

    public func routines() async throws -> RoutinesResponse { try await client.get("\(base)/schedules") }
    public func create(_ routine: NewRoutine) async throws -> Routine { try await client.call("POST", "\(base)/schedules", body: routine) }
    /// Send only the fields that changed.
    public func update(routine id: String, _ change: [String: JSONValue]) async throws -> Routine {
        try await client.call("PATCH", "\(base)/schedules/\(id)", body: change)
    }
    public func delete(routine id: String) async throws { try await client.run("DELETE", "\(base)/schedules/\(id)") }
    private struct Outcome: Decodable { struct Body: Decodable { let status: String }; let outcome: Body }
    /// Started, queued or failed. A repeat with the same requestId reports on the run it already started.
    public func run(routine id: String, requestId: String) async throws -> String { (try await client.call("POST", "\(base)/schedules/\(id)/run", body: ["requestId": requestId]) as Outcome).outcome.status }
    private struct Runs: Decodable { let runs: [Routine.Run] }
    public func runs(routine id: String, before: Routine.Run? = nil) async throws -> [Routine.Run] {
        let query = before.map { ["before": "\(ISODate.format($0.startedAt))|\($0.id)"] } ?? [:]
        return (try await client.get("\(base)/schedules/\(id)/runs", query: query) as Runs).runs
    }

    // MARK: Activity

    public func activity(before: String? = nil, mine: Bool) async throws -> ActivityPage {
        var query: [String: String] = [:]
        if let before { query["before"] = before }
        if mine { query["mine"] = "1" }
        return try await client.get("\(base)/synthesis-runs", query: query)
    }
    public func run(_ id: String) async throws -> RunDetail { try await client.get("\(base)/runs/\(id)") }
    public func transcript(stepRun id: String, cursor: Int? = nil) async throws -> RunTranscript {
        try await client.get("\(base)/runs/\(id)/transcript", query: cursor.map { ["cursor": String($0)] } ?? [:])
    }

    // MARK: Context

    /// Nil when Draft has not written any context yet.
    public func context() async throws -> ContextSnapshot? {
        do { return try await tool("context.read") }
        catch let error as APIError where error.code == "no_context_yet" { return nil }
    }

    private struct Export: Decodable { let url: URL }
    /// Downloads the export into a new folder in the given one, which must still exist when the download ends. The link opens the whole export for anyone, so it never leaves this function.
    public func exportContext(into parent: URL) async throws -> URL {
        let made: Export = try await tool("context.export")
        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        let (temporary, answer) = try await session.download(from: made.url)
        defer { try? FileManager.default.removeItem(at: temporary) }
        guard (answer as? HTTPURLResponse)?.statusCode == 200 else { throw APIError.unclear(status: 0) }
        let folder = parent.appending(path: "export-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let file = folder.appending(path: "draft-context.zip")
        try FileManager.default.moveItem(at: temporary, to: file)
        return file
    }

    // MARK: Connections

    private struct Connections: Decodable { let connections: [Connection] }
    public func connections() async throws -> [Connection] { (try await client.get("\(base)/connections") as Connections).connections }
    public func connect(provider: String, key: String, accountKind: String?) async throws {
        var body = ["provider": provider, "api_token": key]
        if let accountKind { body["account_kind"] = accountKind }
        try await client.run("POST", "\(base)/connections", body: body)
    }
    public func disconnect(provider: String, accountKind: String?) async throws {
        try await client.run("DELETE", "\(base)/connections/\(provider)", query: accountKind.map { ["account_kind": $0] } ?? [:])
    }
    private func sessions(_ setup: ToolCatalog.Setup) -> String { setup == .github ? "\(base)/github/install-sessions" : "\(base)/google/connect-sessions" }
    public func startConnect(_ setup: ToolCatalog.Setup) async throws -> ConnectStart { try await client.call("POST", sessions(setup)) }
    public func pollConnect(_ setup: ToolCatalog.Setup, code: String) async throws -> ConnectPoll { try await client.get("\(sessions(setup))/\(code)") }

    // MARK: Settings

    public func modelProvider() async throws -> ModelProvider { try await client.get("\(base)/model-provider") }
    public func save(modelProvider: String) async throws { try await client.run("PUT", "\(base)/model-provider", body: ["provider": modelProvider]) }
    private struct Invite: Decodable { let url: URL? }
    public func inviteLink(create: Bool) async throws -> URL? { (try await client.get("/invites/mine", query: create ? [:] : ["create": "false"]) as Invite).url }
    public func save(analytics: Bool) async throws { try await client.run("PATCH", "/me/privacy", body: ["analytics_consent": analytics]) }
}
