/// Decides whether an answer from the server may still change the phone. Something can happen while a request is on its way,
/// and an older answer must not undo it. Every request takes a ticket, and every answer is judged with it.
struct Freshness: Equatable, Sendable {
    struct Ticket: Equatable, Sendable { fileprivate let at: Int }
    enum Verdict: Equatable, Sendable {
        case use
        /// The person read something meanwhile, so the counts in the answer are old.
        case askAgain
        /// The person lost the room meanwhile.
        case drop
    }

    private var clock = 0
    private var addedAt: [String: Int] = [:]
    private var removedAt: [String: Int] = [:]
    private var readAt: [String: Int] = [:]

    /// Take it right before the request goes out.
    mutating func ask() -> Ticket { clock += 1; return Ticket(at: clock) }

    mutating func added(_ roomId: String) { clock += 1; addedAt[roomId] = clock }
    mutating func removed(_ roomId: String) { clock += 1; removedAt[roomId] = clock }
    mutating func read(_ roomIds: some Sequence<String>) { clock += 1; for id in roomIds { readAt[id] = clock } }

    func judge(_ roomId: String, _ ticket: Ticket) -> Verdict {
        if removedAt[roomId] ?? 0 > ticket.at { return .drop }
        return readAt[roomId] ?? 0 > ticket.at ? .askAgain : .use
    }

    /// Rooms that a list asked for with this ticket cannot know yet, so their absence from it means nothing.
    func roomsAdded(since ticket: Ticket) -> Set<String> { Set(addedAt.filter { $0.value > ticket.at }.keys) }
}
