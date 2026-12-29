import DraftKit
import Foundation
import PostHog
import SwiftUI

/// What the app tells PostHog. Values are coded: never the text of a message, a name or a file.
enum AnalyticsEvent {
    case appOpened
    case viewNavigated(String)
    case signedIn(method: String)
    case consentGranted
    case homeViewed(needsYou: Int)
    case homeCardOpened(kind: String)
    case draftAsked(isSuggestion: Bool)
    case routineSetupStarted
    case roomOpened(kind: String)
    case roomCreated(kind: String)
    case roomMessageSent(kind: String, isReply: Bool, files: Int)
    case roomMessageFailed(kind: String, isReply: Bool, code: String)

    /// Names that web or desktop use too stay the same here, so one chart covers every app.
    var parts: (name: String, properties: [String: Any]) {
        switch self {
        case .appOpened: ("app_opened", [:])
        case .viewNavigated(let view): ("view_navigated", ["view": view])
        case .signedIn(let method): ("signed_in", ["method": method])
        case .consentGranted: ("analytics_consent_granted", [:])
        case .homeViewed(let count): ("home_viewed", ["needs_you_count": count])
        case .homeCardOpened(let kind): ("home_card_opened", ["kind": kind])
        case .draftAsked(let isSuggestion): ("draft_asked", ["is_suggestion": isSuggestion])
        case .routineSetupStarted: ("routine_setup_started", [:])
        case .roomOpened(let kind): ("room_opened", ["kind": kind])
        case .roomCreated(let kind): ("room_created", ["kind": kind])
        case .roomMessageSent(let kind, let isReply, let files): ("room_message_sent", ["kind": kind, "is_reply": isReply, "file_count": files])
        case .roomMessageFailed(let kind, let isReply, let code): ("room_message_failed", ["kind": kind, "is_reply": isReply, "error_code": code])
        }
    }
}

/// The only place that knows PostHog. A build without a key, such as staging, sends nothing.
@MainActor
enum Analytics {
    struct User: Equatable { let id: String, email: String, workspaceId: String }
    /// The person's choice. It is unknown until the server confirms it, because they can change it on another device.
    enum Choice: Equatable { case unknown, off, on(User) }

    private static let key = Bundle.main.object(forInfoDictionaryKey: "DraftPostHogKey") as? String ?? ""
    private static let host = Bundle.main.object(forInfoDictionaryKey: "DraftPostHogHost") as? String ?? ""
    private static var isSetUp = false
    private static var user: User?
    private static var isOff = false
    /// Events from before the choice is known. They go out if it is on.
    private static var pending: [(event: AnalyticsEvent, at: Date)] = []

    static func track(_ event: AnalyticsEvent) {
        guard !key.isEmpty else { return }
        if user != nil { return capture(event, at: .now) }
        // The app hears of a new choice a moment after the person made it.
        if case .consentGranted = event {} else if isOff { return }
        if pending.count < 100 { pending.append((event, .now)) }
    }

    static func apply(_ choice: Choice) {
        guard !key.isEmpty else { return }
        isOff = choice == .off
        if case .on(let next) = choice { return start(next) }
        if isOff { pending = [] }
        stop()
    }

    /// iOS can close the app at any time after it leaves the screen.
    static func flush() { if user != nil { PostHogSDK.shared.flush() } }

    private static func start(_ next: User) {
        guard next != user else { return }
        if let user, user.id != next.id { stop() }
        let isNew = user == nil
        if !isSetUp { isSetUp = true; PostHogSDK.shared.setup(config()) }
        if isNew { PostHogSDK.shared.optIn() }
        PostHogSDK.shared.register(["platform": "ios", "workspace_id": next.workspaceId])
        PostHogSDK.shared.identify(next.id, userProperties: ["email": next.email])
        user = next
        pending.forEach { capture($0.event, at: $0.at) }
        pending = []
        if isNew { PostHogSDK.shared.startSessionRecording() }
    }

    private static func stop() {
        guard user != nil else { return }
        user = nil
        PostHogSDK.shared.stopSessionRecording()
        PostHogSDK.shared.optOut()
        PostHogSDK.shared.reset()
    }

    private static func capture(_ event: AnalyticsEvent, at date: Date) {
        let (name, properties) = event.parts
        PostHogSDK.shared.capture(name, properties: properties, timestamp: date)
    }

    private static func config() -> PostHogConfig {
        let config = host.isEmpty ? PostHogConfig(projectToken: key) : PostHogConfig(projectToken: key, host: host)
        config.captureApplicationLifecycleEvents = false
        config.captureScreenViews = false
        config.preloadFeatureFlags = false
        config.surveys = false
        config.capturePushNotificationSubscriptions = false
        config.capturePushNotificationOpened = false
        // `start` turns replay on, so it never runs before the person's choice is known.
        config.sessionReplay = false
        // Text shows, as in the web app. The SDK always hides passwords.
        config.sessionReplayConfig.maskAllTextInputs = false
        // Addresses of files are signed links, which must not leave the app.
        config.sessionReplayConfig.captureNetworkTelemetry = false
        return config
    }
}

extension Room {
    var analyticsKind: String { kind == .channel ? "channel" : isGroup ? "group" : "direct" }
}

extension Router {
    /// The screen the person looks at, as a coded name.
    var analyticsView: String {
        guard let route = paths[tab]?.last else {
            return switch tab {
            case .home: showsDraftChat ? "home_chat" : "home"
            case .chats: "channels"
            case .dms: "dms"
            case .more: "more"
            }
        }
        return switch route {
        case .room: "room"
        case .thread: "thread"
        case .routines: "routines"
        case .routine: "routine"
        case .context: "context"
        case .document: "context_document"
        case .activity: "activity"
        case .run, .record: "run"
        case .transcript: "transcript"
        case .connections: "connections"
        case .settings: "settings"
        }
    }
}

extension View {
    /// Replay hides pictures, and it takes a segmented control or an icon in a list for one.
    func shownInReplay() -> some View { postHogNoMask() }
}
