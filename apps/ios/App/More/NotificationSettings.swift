import DraftKit
import SwiftUI

struct NotificationSettings: View {
    @Environment(\.workspace) private var workspace
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @Environment(Toasts.self) private var toasts
    @State private var settings: [PushCategory: Bool]?
    @State private var failed = false
    private var push: PushCenter { .shared }

    var body: some View {
        Section("Notifications") {
            if push.permission == .denied {
                Text("Notifications for Draft are off on this iPhone.").font(.footnote).foregroundStyle(Color(.textSecondary))
                Button("Turn them on in iPhone Settings") { UIApplication.shared.open(URL(string: UIApplication.openNotificationSettingsURLString)!) }
            } else if push.permission == .notDetermined {
                Button("Turn on notifications") { Task { await push.ask() } }
            }
            if let settings {
                ForEach(PushCategory.allCases) { category in
                    Toggle(label(category), isOn: Binding(get: { settings[category] ?? false }, set: { save(category, $0) }))
                }
            } else if failed { Button("Could not load your choices. Try again") { Task { await load() } } }
            else { Skeleton("Loading your notification choices") { Bone(.body, 180) } }
        }
        .listRowBackground(Color(.raised))
        .task { await load() }
        .onChange(of: scenePhase) { Task { await push.refresh() } }
    }

    private func label(_ category: PushCategory) -> String {
        switch category {
        case .dm: "Direct messages and group chats"
        case .mention: "Mentions"
        case .threadReply: "Replies in your threads"
        case .channelMessage: "All channel messages"
        }
    }

    private func load() async {
        await push.refresh()
        do { settings = try await workspace.api.pushSettings(); failed = false } catch { failed = true }
    }

    private func save(_ category: PushCategory, _ isOn: Bool) {
        let old = settings?[category]
        settings?[category] = isOn
        Task {
            do { try await workspace.api.savePush(category, isOn) } catch {
                settings?[category] = old
                toasts.show("Could not save your choice. Try again.", isError: true)
            }
        }
    }
}
