import Foundation

/// A question an agent asks, as its card needs it.
public struct AgentQuestion: Equatable, Sendable, Identifiable {
    public struct Option: Equatable, Hashable, Sendable { public let label: String; public let description: String? }
    /// Its place in the request. The server takes answers by place.
    public let id: Int
    public let header: String?
    public let text: String
    public let options: [Option]
    public let allowsSeveral: Bool
    public let allowsOther: Bool
    public let isSecret: Bool
}

/// A request that waits for a person.
public struct AgentRequest: Equatable, Sendable, Identifiable {
    public let id: String
    /// approval, question or plan.
    public let kind: String
    public let tool: String
    public let input: JSONValue?
    public let plan: String?
    public let questions: [AgentQuestion]

    init?(_ event: SessionEvent) {
        guard event.kind == "permission_request", let id = event.payload["requestId"]?.string else { return nil }
        self.id = id
        kind = event.payload["kind"]?.string ?? "approval"
        tool = event.payload["name"]?.string ?? "Tool"
        input = event.payload["input"]
        plan = event.payload["plan"]?.string
        questions = (event.payload["questions"]?.array ?? []).enumerated().map { index, question in
            let options = (question["options"]?.array ?? []).compactMap { option in
                option["label"]?.string.map { AgentQuestion.Option(label: $0, description: option["description"]?.string) }
            }
            return AgentQuestion(id: index, header: question["header"]?.string, text: question["question"]?.string ?? "", options: options,
                                 allowsSeveral: question["multiSelect"]?.bool ?? false, allowsOther: question["isOther"]?.bool ?? options.isEmpty,
                                 isSecret: question["isSecret"]?.bool ?? false)
        }
    }
}

/// What a person reads of an agent's transcript.
public enum TranscriptItem: Equatable, Sendable, Identifiable {
    case person(seq: Int, author: String?, text: String, at: Date)
    case agent(seq: Int, text: String, at: Date)
    /// Work between messages, on one quiet line.
    case steps(seq: Int, names: [String], failed: Int)
    case note(seq: Int, text: String)
    case decided(seq: Int, text: String)

    public var id: Int {
        switch self {
        case .person(let seq, _, _, _), .agent(let seq, _, _), .steps(let seq, _, _), .note(let seq, _), .decided(let seq, _): seq
        }
    }
}

public enum Transcript {
    /// Splits the "[Ana via Draft #1a2b3c4d]" tag that Draft puts before a message sent through the app.
    static func splitAuthor(_ text: String) -> (author: String?, input: String?, text: String) {
        guard let match = text.firstMatch(of: #/^\[([^\]\n]{1,60}) via Draft(?: #([0-9a-f]{8}))?\]\s*/#) else { return (nil, nil, text) }
        return (String(match.1), match.2.map(String.init), String(text[match.range.upperBound...]))
    }

    static func plain(_ text: String) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false)
            .filter { !($0.hasPrefix("[Attached: ") && $0.hasSuffix("]")) }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Input tags in the transcript, so a message it already holds is not also shown as waiting.
    static func arrivedInputs(_ events: [SessionEvent]) -> Set<String> {
        Set(events.lazy.filter { $0.kind == "user_message" }.compactMap { event in
            event.payload["input_id"]?.string.map { String($0.prefix(8)) } ?? splitAuthor(event.payload["text"]?.string ?? "").input
        })
    }

    /// What a tool call worked on, on one line: its command, file or question.
    private static func subject(_ input: JSONValue?) -> String? {
        for key in ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt"] {
            guard let text = input?[key]?.string?.split(whereSeparator: \.isWhitespace).joined(separator: " "), !text.isEmpty else { continue }
            return text.count > 160 ? text.prefix(160) + "…" : text
        }
        return nil
    }

    /// `showsSubjects` adds what each tool call worked on to its name, for a page about one run.
    public static func items(_ events: [SessionEvent], showsSubjects: Bool = false) -> [TranscriptItem] {
        var items: [TranscriptItem] = []
        var requests: [String: AgentRequest] = [:]
        var previews: [String] = []
        func addStep(_ seq: Int, _ name: String) {
            if case .steps(let first, let names, let failed)? = items.last { items[items.count - 1] = .steps(seq: first, names: names + [name], failed: failed) }
            else { items.append(.steps(seq: seq, names: [name], failed: 0)) }
        }
        // A sub-agent's own steps belong to the step that started it.
        for event in events where event.payload["agent_id"]?.string == nil {
            let text = event.payload["text"]?.string ?? ""
            switch event.kind {
            case "user_message":
                previews = []
                let sent = splitAuthor(text)
                let words = plain(sent.text)
                if let type = event.source?["type"]?.string {
                    items.append(.note(seq: event.seq, text: type == "peer_message" ? words : "A session Draft started has news"))
                } else if !words.isEmpty {
                    items.append(.person(seq: event.seq, author: event.authorName ?? sent.author, text: words, at: event.createdAt))
                }
            case "assistant_text":
                let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !words.isEmpty else { break }
                // A message that ends in a request is sent early, and its real copy follows.
                if event.payload["preview"]?.bool == true { previews.append(words) }
                else if let index = previews.firstIndex(where: { words.hasPrefix($0.prefix(200)) }) { previews.remove(at: index); break }
                items.append(.agent(seq: event.seq, text: words, at: event.createdAt))
            case "tool_use":
                let name = event.payload["name"]?.string ?? "Tool"
                addStep(event.seq, [name, showsSubjects ? subject(event.payload["input"]) : nil].compactMap(\.self).joined(separator: ": "))
            case "tool_result":
                if event.payload["is_error"]?.bool == true, case .steps(let seq, let names, let failed)? = items.last { items[items.count - 1] = .steps(seq: seq, names: names, failed: failed + 1) }
            case "session_note": if !text.isEmpty { items.append(.note(seq: event.seq, text: text)) }
            case "permission_request": if let request = AgentRequest(event) { requests[request.id] = request }
            case "permission_resolved":
                guard let request = event.payload["requestId"]?.string.flatMap({ requests[$0] }), let decision = event.payload["decision"]?.string else { break }
                let who = event.payload["by_name"]?.string ?? "You"
                let subject = request.kind == "question" ? "a question" : request.kind == "plan" ? "the plan" : request.tool
                let verb = request.kind == "question" ? (decision == "allow" ? "answered" : "skipped") : decision == "allow" ? "allowed" : "refused"
                items.append(.decided(seq: event.seq, text: "\(who) \(verb) \(subject)"))
            default: break
            }
        }
        return items
    }
}
