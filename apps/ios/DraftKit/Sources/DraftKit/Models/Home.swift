import Foundation

public struct Identity: Codable, Equatable, Sendable {
    public var id: String
    public var email: String
    public var displayName: String?
    public var organizationId: String?
    public var organizationRole: String?
    public var status: String?
    public var onboardingCompletedAt: String?
    public var workspaceId: String?
    public var analyticsConsent: Bool?

    enum CodingKeys: String, CodingKey {
        case id, email, status
        case displayName = "display_name", organizationId = "organization_id", organizationRole = "organization_role"
        case onboardingCompletedAt = "onboarding_completed_at", workspaceId = "workspace_id", analyticsConsent = "analytics_consent"
    }

    public enum Access: Equatable, Sendable { case ready(workspaceId: String), disabled, joinUnfinished, noWorkspace }

    /// What opens for this person. A disabled account can still name a workspace, so it is checked first.
    public var access: Access {
        if status == "disabled" { return .disabled }
        if organizationId == nil || onboardingCompletedAt == nil { return .joinUnfinished }
        return workspaceId.map { .ready(workspaceId: $0) } ?? .noWorkspace
    }

    public var name: String { displayName?.isEmpty == false ? displayName! : email }
}

/// One event of an agent's transcript. The payload keeps its own shape because it differs by kind.
public struct SessionEvent: Codable, Equatable, Identifiable, Sendable {
    public var seq: Int
    public var kind: String
    public var payload: JSONValue
    public var createdAt: Date
    public var authorName: String?
    public var source: JSONValue?
    public var sourceId: String?
    public var id: Int { seq }

    enum CodingKeys: String, CodingKey { case seq, kind, payload, source, createdAt = "created_at", authorName = "author_name", sourceId = "source_id" }
}

public struct SessionInput: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var text: String
    public var state: String
    public var reason: String?
    public var revision: Int?
    public var mine: Bool?
    public var createdAt: Date

    enum CodingKeys: String, CodingKey { case id, text, state, reason, revision, mine, createdAt = "created_at" }
}

public struct SessionState: Codable, Equatable, Sendable {
    public var id: String
    public var status: String
    public var title: String?
    public var revision: Int?
    public var lastSeq: Int
    public var lastTurnSettledSeq: Int?
    public var harness: String?

    enum CodingKeys: String, CodingKey { case id, status, title, revision, harness, lastSeq = "last_seq", lastTurnSettledSeq = "last_turn_settled_seq" }
}

public struct SessionView: Codable, Sendable {
    public struct Page: Codable, Sendable {
        public var events: [SessionEvent]
        public var dependencies: [SessionEvent]
        public var before: Int?
        public var hasOlder: Bool
        public var hasNewer: Bool
        public var through: Int
        public var readThrough: Int
    }
    public struct Snapshot: Codable, Sendable {
        public var session: SessionState
        public var inputs: [SessionInput]
        public var approvals: [SessionEvent]
    }
    public var page: Page
    public var snapshot: Snapshot?
}

public struct HomeSession: Codable, Equatable, Sendable {
    public struct Session: Codable, Equatable, Sendable { public var id: String; public var model: String? }
    public var session: Session
    public var canReply: Bool
    enum CodingKeys: String, CodingKey { case session, canReply = "can_reply" }
}

public struct HomeModel: Codable, Hashable, Identifiable, Sendable { public var id: String; public var name: String }

/// One thing that needs the person. The fields it has depend on its kind.
public struct NeedsYouRow: Codable, Equatable, Identifiable, Sendable {
    public struct Notification: Codable, Equatable, Sendable {
        public var id: String
        public var type: String
        public var subject: String
        public var text: String
        public var refType: String?
        public var refId: String?
    }
    public var kind: String
    public var id: String
    public var sessionId: String?
    public var title: String?
    public var openCount: Int?
    public var runId: String?
    public var question: String?
    public var notification: Notification?
    public var provider: String?
    public var subject: String?
    public var channel: String?

    public enum Action: Equatable, Sendable {
        case answer, done, notMine, approvePerson(String), rejectPerson(String)
        case openSession(String), openRun(String), openConnections
    }

    public var tag: String {
        switch kind {
        case "approval": "Approval"
        case "input_request": "Question"
        case "connection_attention": "Reconnect"
        case "failed_delivery": "Failed send"
        default:
            switch notification?.type {
            case "question": "Question"
            case "todo_routed": "To-do"
            case "identity_proposed": "Teammate"
            case "todo_reassign": "Reassign"
            case "connection_attention": "Reconnect"
            case "run_failed": "Failed run"
            default: "Action"
            }
        }
    }

    public var headline: String {
        switch kind {
        case "approval": "\(title ?? "A session") is waiting for \(openCount == 1 ? "an approval" : "\(openCount ?? 0) approvals")"
        case "input_request": question ?? "Draft has a question"
        case "connection_attention": "\(ToolCatalog.name(of: provider ?? "")) stopped working"
        case "failed_delivery": "\(channel == "email" ? "Email" : channel ?? "A message") to someone failed: \(subject ?? "")"
        default: notification?.subject ?? ""
        }
    }

    public var detail: String? {
        if kind == "connection_attention" { return "Reconnect it to keep it working." }
        return notification?.text.isEmpty == false ? notification?.text : nil
    }

    /// The buttons this row gets, most important first. The same rules as web.
    public var actions: [Action] {
        switch kind {
        case "approval": return sessionId.map { [.openSession($0)] } ?? []
        case "connection_attention": return [.openConnections]
        case "notification":
            guard let notification else { return [] }
            switch (notification.type, notification.refType, notification.refId) {
            case ("question", _, _): return [.answer]
            case ("todo_routed", _, _): return [.done, .notMine]
            case ("identity_proposed", "person", let id?): return [.approvePerson(id), .rejectPerson(id)]
            case ("connection_attention", "credential", _): return [.openConnections]
            case ("run_failed", "agent_run", let id?): return [.openRun(id), .done]
            default: return [.done]
            }
        default: return []
        }
    }
}

public struct NeedsYou: Codable, Equatable, Sendable {
    public var count: Int
    public var rows: [NeedsYouRow]
    public var partial: Bool?
}
