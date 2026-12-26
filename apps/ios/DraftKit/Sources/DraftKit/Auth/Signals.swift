import Foundation
import Supabase

/// What a private topic can tell the app.
public enum Signal: Sendable {
    /// Joined, joined again, or missed something for sure. Fetch what the topic covers.
    case catchUp
    case event(name: String, payload: Data)
}

public protocol SignalSource: Sendable {
    /// Listens until the task that reads it is cancelled.
    func watch(_ topic: String) -> AsyncStream<Signal>
}

/// Private broadcast topics over Supabase Realtime. It joins again every 5 minutes and after a token refresh, as web does,
/// because the server checks who may listen only when a person joins.
public final class SupabaseSignals: SignalSource {
    private let client: SupabaseClient
    private static let rejoinAfter: Duration = .seconds(5 * 60)

    public init(client: SupabaseClient) { self.client = client }

    private enum Wake { case rejoin, dropped }

    public func watch(_ topic: String) -> AsyncStream<Signal> {
        AsyncStream { continuation in
            let task = Task { [client] in
                var failures = 0
                while !Task.isCancelled {
                    let channel = client.channel(topic) { $0.isPrivate = true }
                    let listening = channel.onBroadcast(event: "*") { message in
                        guard let name = message["event"]?.stringValue else { return }
                        let payload = message["payload"].flatMap { try? JSONEncoder().encode($0) } ?? Data("{}".utf8)
                        continuation.yield(.event(name: name, payload: payload))
                    }
                    do {
                        try await client.realtimeV2.setAuth(client.auth.session.accessToken)
                        try await channel.subscribeWithError()
                        failures = 0
                        continuation.yield(.catchUp)
                        await Self.untilRejoin(client, channel)
                    } catch {
                        failures += 1
                    }
                    listening.cancel()
                    await client.removeChannel(channel)
                    if failures > 0 { try? await Task.sleep(for: .seconds(min(30, 1 << min(failures, 5)))) }
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Returns when the channel should be joined again: on time, after a token refresh, or because it dropped.
    private static func untilRejoin(_ client: SupabaseClient, _ channel: RealtimeChannelV2) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { try? await Task.sleep(for: rejoinAfter) }
            group.addTask { for await change in client.auth.authStateChanges where change.event == .tokenRefreshed { return } }
            group.addTask { for await status in channel.statusChange where status == .unsubscribed { return } }
            await group.next()
            group.cancelAll()
        }
    }
}
