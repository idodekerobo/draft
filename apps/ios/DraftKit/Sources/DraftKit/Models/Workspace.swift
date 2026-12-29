import Foundation

// MARK: Routines

public struct Routine: Codable, Identifiable, Equatable, Sendable {
    public struct Run: Codable, Equatable, Identifiable, Sendable {
        /// The id of the run's session, which holds its transcript.
        public var id: String
        public var status: String
        public var startedAt: Date
        public var endedAt: Date?
        public var result: String?
        public var skipReason: String?
    }
    public struct LastRun: Codable, Equatable, Sendable { public var status: String; public var outcome: String?; public var completedAt: Date? }
    public struct Agent: Codable, Equatable, Sendable {
        public var prompt: String
        public var harness: String
        public var model: String?
        public var reasoningEffort: String?
        public var createdByName: String?
        public var lastRun: Run?
        public var canNotify: Bool?
        public var canReadGmail: Bool?
        public var canEditDrive: Bool?
        public var canUseCalendar: Bool?
        public var postChannels: JSONValue?
        public var postRooms: [String]?
        public var github: JSONValue?
        public var builtInTools: [String]?
        public var events: [String]?
        public var steps: [JSONValue]?
    }
    public struct BuiltIn: Codable, Equatable, Sendable { public var prompt: String; public var harness: String; public var model: String? }
    public var id: String
    public var taskType: String
    public var title: String
    public var routineDescription: String
    public var scheduleDescription: String
    public var preset: String
    public var time: String?
    public var weekday: String?
    public var timezone: String
    public var enabled: Bool
    public var editable: String
    public var needsReconnect: Bool
    public var nextRunAt: Date?
    public var lastRun: LastRun?
    public var builtIn: BuiltIn?
    public var agent: Agent?
    /// once, recurring or event.
    public var kind: String
    public var runAt: Date?
    public var firedAt: Date?
    public var visibility: String
    public var canEdit: Bool?
    public var cron: String?
}

public struct RoutinesResponse: Codable, Sendable { public var routines: [Routine]; public var canEdit: Bool; public var agents: [String: String]?; public var connectedProviders: [String]? }

public struct RoutineSchedule: Codable, Equatable, Sendable {
    public var preset: String
    public var time: String?
    public var weekday: String?
    public var timezone: String?
    public init(preset: String, time: String? = nil, weekday: String? = nil, timezone: String? = nil) {
        self.preset = preset; self.time = time; self.weekday = weekday; self.timezone = timezone
    }
}

/// How a routine starts: on a schedule, or when something happens. With neither, only Run now starts it.
public enum RoutineStart: Encodable, Equatable, Sendable {
    case schedule(RoutineSchedule)
    case events([String])

    private enum Keys: String, CodingKey { case schedule, events }
    public func encode(to encoder: Encoder) throws {
        var box = encoder.container(keyedBy: Keys.self)
        switch self {
        case .schedule(let schedule): try box.encode(schedule, forKey: .schedule)
        case .events(let events): try box.encodeNil(forKey: .schedule); try box.encode(events, forKey: .events)
        }
    }

    /// The change to send, with only the parts that differ, or nil. Null turns the schedule off. Going back to a schedule clears the triggers, and a routine that had both keeps both.
    public func change(from old: RoutineStart, oldEvents: [String]) throws -> JSONValue? {
        var parts: [String: JSONValue] = [:]
        var events = oldEvents
        switch self {
        case .schedule(let schedule):
            if case .events = old { events = [] }
            if self != old { parts["schedule"] = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(schedule)) }
        case .events(let picked):
            events = picked
            if case .schedule = old { parts["schedule"] = .null }
        }
        if Set(events) != Set(oldEvents) { parts["events"] = .array(events.map(JSONValue.string)) }
        return parts.isEmpty ? nil : .object(parts)
    }
}

/// What can start a routine, and the connection each one needs. The same list as `core/src/routine-triggers.ts`.
public enum RoutineTriggers {
    public struct Trigger: Identifiable, Hashable, Sendable { public let id: String; public let provider: String; public let label: String }
    public static let all = [
        Trigger(id: "fireflies.meeting_summarized", provider: "fireflies", label: "A Fireflies meeting is summarized"),
        Trigger(id: "granola.note_ready", provider: "granola", label: "A Granola meeting note is ready"),
        Trigger(id: "github.pull_request_opened", provider: "github", label: "A pull request is opened"),
        Trigger(id: "github.pull_request_merged", provider: "github", label: "A pull request is merged"),
        Trigger(id: "github.push", provider: "github", label: "Commits land on the default branch"),
        Trigger(id: "linear.issue_created", provider: "linear", label: "A Linear issue is created"),
        Trigger(id: "linear.issue_completed", provider: "linear", label: "A Linear issue is completed"),
    ]
    /// The triggers to offer, and the names of the tools to connect for the rest. A picked trigger always shows, so it can be taken away.
    public static func offered(connected: [String]?, picked: [String]) -> (triggers: [Trigger], missing: [String]) {
        let isConnected: (Trigger) -> Bool = { connected?.contains($0.provider) ?? true }
        var missing: [String] = []
        for trigger in all where !isConnected(trigger) {
            let name = ToolCatalog.name(of: trigger.provider)
            if !missing.contains(name) { missing.append(name) }
        }
        return (all.filter { isConnected($0) || picked.contains($0.id) }, missing)
    }
}

public struct NewRoutine: Encodable, Sendable {
    /// Names this one new routine, so sending it again never makes a second one.
    public var requestId: String
    public var title: String
    public var prompt: String
    public var harness: String
    public var model: String?
    public var when: RoutineStart
    // The server grants what the owner has connected when these are left out. The phone cannot show those choices, so it asks for none.
    public let canNotify = false
    public let canReadGmail = false
    public let canEditDrive = false
    public let canUseCalendar = false
    public let builtInTools: [String] = []

    public init(requestId: String, title: String, prompt: String, harness: String, model: String?, when: RoutineStart) {
        self.requestId = requestId; self.title = title; self.prompt = prompt; self.harness = harness; self.model = model; self.when = when
    }
}

/// The agents and models a routine can use. The same list as `core/src/harnesses`.
public enum RoutineAgents {
    public struct Model: Hashable, Sendable {
        public let alias: String?
        public let label: String
        public init(alias: String?, label: String) { self.alias = alias; self.label = label }
    }
    public struct Agent: Hashable, Identifiable, Sendable { public let id: String; public let label: String; public let models: [Model] }
    public static let all: [Agent] = [
        Agent(id: "claude", label: "Claude Code", models: [
            Model(alias: nil, label: "Default"), Model(alias: "opus", label: "Opus 5.6"), Model(alias: "sonnet", label: "Sonnet 5.6"),
            Model(alias: "fable", label: "Fable 5.2"), Model(alias: "haiku", label: "Haiku 5.5"),
        ]),
        Agent(id: "codex", label: "Codex", models: [
            Model(alias: nil, label: "Default"), Model(alias: "gpt-6.3-astra", label: "GPT-6.3-Astra"), Model(alias: "gpt-6.2-sol", label: "GPT-6.2-Sol"),
            Model(alias: "gpt-6.2-astra", label: "GPT-6.2-Astra"), Model(alias: "gpt-6.1-terra", label: "GPT-6.1 Terra"), Model(alias: "gpt-6-luna", label: "GPT-6-Luna"),
        ]),
    ]
    /// What the agent can do in every routine, whatever is ticked.
    public static func alwaysOn(_ harness: String) -> String { harness == "codex" ? "run shell commands and edit files" : "read files" }
    public static func label(harness: String, model: String?) -> String {
        guard let agent = all.first(where: { $0.id == harness }) else { return harness }
        guard let model else { return agent.label }
        return "\(agent.label), \(agent.models.first { $0.alias == model }?.label ?? model)"
    }
}

// MARK: Activity

public struct ActivityRun: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var kind: String?
    public var sessionId: String?
    public var routineId: String?
    public var routineTitle: String?
    public var routineKind: String?
    public var status: String
    public var outcome: String?
    public var triggerType: String?
    public var resultSummary: String?
    public var startedAt: Date?
    public var completedAt: Date?
    public var createdAt: Date
    public var stepCount: Int?

    public enum State: Sendable { case running, succeeded, failed }
    public var state: State {
        if ["queued", "preparing", "running", "validating", "committing"].contains(status) { return .running }
        return status == "succeeded" ? .succeeded : .failed
    }

    public var headline: String {
        switch kind {
        case "routine": return routineTitle ?? "Routine"
        case "summarization": return "Summarization"
        case "interactive": return "Interactive session"
        default:
            guard let trigger = triggerType, let first = trigger.first else { return "Context update" }
            return "\(first.uppercased())\(trigger.dropFirst().replacingOccurrences(of: "_", with: " ")) context update"
        }
    }

    public var resultText: String {
        if let resultSummary, !resultSummary.isEmpty { return resultSummary }
        switch outcome {
        case "changed": return "Context updated"
        case "no_change": return "No changes"
        case "failure": return "Failed"
        case "stale": return "Stale"
        default: return state == .running ? "In progress" : state == .failed ? "Failed" : "Completed"
        }
    }
}

/// One run as its page shows it, from Activity or from a routine's past runs.
public struct RunRecord: Hashable, Sendable {
    public var title: String
    public var state: ActivityRun.State
    /// Says more than the state, such as "Cancelled" or "Skipped".
    public var status: String
    public var startedAt: Date
    public var endedAt: Date?
    public var result: String?
    /// Holds the transcript. Nil for a run that keeps none.
    public var sessionId: String?
    public var isRoutine: Bool

    public init(_ run: ActivityRun) {
        title = run.headline; state = run.state; startedAt = run.startedAt ?? run.createdAt; endedAt = run.completedAt
        status = run.state == .running ? "In progress" : run.state == .succeeded ? "Completed" : run.status.prefix(1).uppercased() + run.status.dropFirst()
        result = run.resultSummary; sessionId = run.sessionId; isRoutine = run.kind == "routine"
    }
    public init(_ run: Routine.Run, of routine: String) {
        title = routine; startedAt = run.startedAt; endedAt = run.endedAt; sessionId = run.id; isRoutine = true
        state = run.status == "failed" ? .failed : run.status == "running" ? .running : .succeeded
        status = run.status == "running" ? "In progress" : run.status.prefix(1).uppercased() + run.status.dropFirst()
        result = run.result ?? run.skipReason
    }
}

public struct UpcomingRoutine: Codable, Identifiable, Equatable, Sendable { public var id: String; public var title: String; public var runAt: Date }

public struct ActivityPage: Codable, Sendable {
    public var runs: [ActivityRun]
    public var nextCursor: String?
    public var upcoming: [UpcomingRoutine]?
}

public struct RunDetail: Codable, Equatable, Sendable {
    public struct StepRun: Codable, Identifiable, Equatable, Sendable {
        public var id: String
        public var status: String
        public var attempt: Int
        public var label: String
        public var summary: String?
        public var failureCode: String?
        public var startedAt: Date?
        public var completedAt: Date?
        public var documentsChanged: [String]
        public var hasTranscript: Bool
    }
    public struct Step: Codable, Identifiable, Equatable, Sendable { public var key: String; public var status: String; public var runs: [StepRun]; public var id: String { key } }
    public var id: String
    public var kind: String
    public var status: String
    public var outcome: String?
    public var summary: String?
    public var routineTitle: String?
    public var startedAt: Date?
    public var completedAt: Date?
    public var failureCode: String?
    public var failedStep: String?
    public var documentsChanged: [String]
    public var steps: [Step]
}

public struct RunTranscript: Codable, Sendable {
    public var events: [SessionEvent]
    public var nextCursor: Int?
    public var unreadable: Bool
    public init(events: [SessionEvent], nextCursor: Int?, unreadable: Bool) { self.events = events; self.nextCursor = nextCursor; self.unreadable = unreadable }
}

// MARK: Context

public struct ContextDocument: Codable, Hashable, Identifiable, Sendable {
    public var path: String
    public var content: String
    public var id: String { path }

    private var parts: [String] { path.split(separator: "/").map(String.init) }
    private static func words(_ slug: String) -> String { slug.replacingOccurrences(of: "[-_]", with: " ", options: .regularExpression).capitalized }

    /// The folder a document belongs to, in plain words. The same names as on web.
    public var section: String { Self.words((parts.first ?? path).replacingOccurrences(of: ".md", with: "")) }

    public var title: String {
        let name = (parts.last ?? path).replacingOccurrences(of: ".md", with: "")
        if name == "index", parts.count > 1 { return Self.words(parts[parts.count - 2]) }
        let numbers = name.split(separator: "-").compactMap { Int($0) }
        guard name.wholeMatch(of: #/\d{4}-\d{2}(-\d{2})?/#) != nil, let date = Calendar(identifier: .gregorian).date(from: DateComponents(year: numbers[0], month: numbers[1], day: numbers.count > 2 ? numbers[2] : 1)) else { return Self.words(name) }
        if numbers.count == 2 { return date.formatted(.dateTime.month(.wide).year()) }
        let day = date.formatted(.dateTime.month(.abbreviated).day())
        return parts.contains("weeks") ? "Week of \(day)" : day
    }

    /// The text without the settings block some documents start with.
    public var text: String {
        guard content.hasPrefix("---"), let end = content.dropFirst(3).range(of: "\n---") else { return content }
        return String(content[end.upperBound...]).trimmingCharacters(in: .newlines)
    }

    /// Documents in reading order by section, without the ones kept for the agent only.
    public static func sections(_ documents: [ContextDocument]) -> [(title: String, documents: [ContextDocument])] {
        let first = ["company", "product", "team", "priorities"], folders = ["months", "weeks", "days"]
        let shown = documents.filter { $0.path.hasSuffix(".md") && !["log", "accepted", "rejected"].contains($0.parts.first ?? "") }
        let groups = Dictionary(grouping: shown) { ($0.parts.first ?? "").replacingOccurrences(of: ".md", with: "") }
        let keys = groups.keys.sorted { (first.firstIndex(of: $0) ?? 99, $0) < (first.firstIndex(of: $1) ?? 99, $1) }
        return keys.map { key in
            (words(key), groups[key]!.sorted { a, b in
                func rank(_ document: ContextDocument) -> Int { document.parts.last == "index.md" && document.parts.count == 2 || document.parts.count == 1 ? -1 : document.parts.count > 2 ? 1 + (folders.firstIndex(of: document.parts[1]) ?? 9) : 0 }
                if rank(a) != rank(b) { return rank(a) < rank(b) }
                // Dated notes read from the newest.
                return rank(a) > 0 ? a.path > b.path : a.path < b.path
            })
        }
    }
}

public struct ContextSnapshot: Codable, Sendable { public var versionNumber: Int; public var createdAt: Date; public var documents: [ContextDocument] }

// MARK: Connections

public struct Connection: Codable, Equatable, Sendable {
    public var provider: String
    public var status: String?
    public var displayName: String?
    public var isMine: Bool?
    public var accountKind: String?
    enum CodingKeys: String, CodingKey { case provider, status, displayName = "display_name", isMine = "is_mine", accountKind = "account_kind" }
}

public struct ToolCatalog {
    public enum Setup: Equatable, Sendable { case github, google, key, web }
    public struct Tool: Identifiable, Hashable, Sendable {
        public let id: String
        public let name: String
        public let about: String
        public let setup: Setup
        public let isPersonal: Bool
        public let isSource: Bool
    }
    public static let all: [Tool] = [
        Tool(id: "gmail", name: "Gmail", about: "Your agent can search it. Nothing stored.", setup: .google, isPersonal: true, isSource: true),
        Tool(id: "google_calendar", name: "Google Calendar", about: "Your agent can read and change your events. Nothing stored.", setup: .google, isPersonal: true, isSource: true),
        Tool(id: "google_drive", name: "Google Drive", about: "Syncs the folders you choose into company context", setup: .google, isPersonal: true, isSource: true),
        Tool(id: "slack", name: "Slack", about: "Reads the channels you choose", setup: .web, isPersonal: false, isSource: true),
        Tool(id: "github", name: "GitHub", about: "Reads pull requests and commits", setup: .github, isPersonal: false, isSource: true),
        Tool(id: "linear", name: "Linear", about: "Reads issues and projects", setup: .key, isPersonal: false, isSource: true),
        Tool(id: "fireflies", name: "Fireflies", about: "Meeting notes from your Fireflies account", setup: .web, isPersonal: true, isSource: true),
        Tool(id: "granola", name: "Granola", about: "Meeting notes from your Granola account", setup: .key, isPersonal: true, isSource: true),
    ]
    public static func name(of provider: String) -> String { all.first { $0.id == provider }?.name ?? provider.prefix(1).uppercased() + provider.dropFirst() }

    public enum State: Equatable, Sendable { case connected(String?), pending, attention, off }

    /// A personal tool shows only the person's own connection. A workspace key counts as connected and is named as one.
    public static func state(of tool: Tool, in rows: [Connection]) -> State {
        let live = rows.filter { $0.provider == tool.id && $0.status != "revoked" && $0.status != "disconnected" }
        var row = live.first
        if tool.isPersonal {
            row = live.first { $0.isMine != false && $0.accountKind != "workspace" }
            if row == nil, live.contains(where: { $0.accountKind == "workspace" && ["connected", "active"].contains($0.status) }) { return .connected("Workspace key") }
        }
        switch row?.status {
        case "connected", "active": return .connected(row?.displayName)
        case "pending": return .pending
        case "degraded", "error": return .attention
        default: return .off
        }
    }
}

public struct ConnectStart: Codable, Sendable {
    public var code: String
    public var link: URL
    enum CodingKeys: String, CodingKey { case code, installUrl, authUrl }
    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        code = try box.decode(String.self, forKey: .code)
        link = try box.decodeIfPresent(URL.self, forKey: .installUrl) ?? box.decode(URL.self, forKey: .authUrl)
    }
    public func encode(to encoder: Encoder) throws {
        var box = encoder.container(keyedBy: CodingKeys.self)
        try box.encode(code, forKey: .code); try box.encode(link, forKey: .installUrl)
    }
}
public struct ConnectPoll: Codable, Sendable { public var status: String; public var errorCode: String?; public var errorMessage: String? }

// MARK: Settings

public struct ModelProvider: Codable, Equatable, Sendable {
    public var provider: String
    public var canEdit: Bool
    public var providers: [JSONValue]
    enum CodingKeys: String, CodingKey { case provider, providers, canEdit = "can_edit" }
}
