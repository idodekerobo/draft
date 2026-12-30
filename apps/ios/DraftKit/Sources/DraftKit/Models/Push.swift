import Foundation

/// What a person is notified about. The same names as `PUSH_CATEGORIES` in core/src/push.ts.
public enum PushCategory: String, CaseIterable, Identifiable, Sendable {
    case dm, mention, threadReply = "thread_reply", channelMessage = "channel_message"
    public var id: String { rawValue }
}

/// One room's own choice. No choice means the person's settings decide.
public enum RoomNotifyLevel: String, CaseIterable, Identifiable, Sendable {
    case all, mentions, mute
    public var id: String { rawValue }
}

/// What a notification opens.
public struct PushTarget: Equatable, Sendable {
    public var workspaceId: String
    public var roomId: String
    public var threadRootId: String?
    public var messageId: String

    /// Nil for a notification this version does not know how to open.
    public init?(userInfo: [AnyHashable: Any]) {
        guard let target = userInfo["target"] as? [String: Any], target["kind"] as? String == "room",
              let workspaceId = target["workspaceId"] as? String, let roomId = target["roomId"] as? String,
              let messageId = target["messageId"] as? String else { return nil }
        self.workspaceId = workspaceId
        self.roomId = roomId
        self.messageId = messageId
        threadRootId = target["threadRootId"] as? String
    }
}
