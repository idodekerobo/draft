import DraftKit
import SwiftUI

/// This person's notification choice for one room.
struct NotifyLevelMenu: View {
    let room: Room
    @Environment(\.workspace) private var workspace
    @Environment(Toasts.self) private var toasts

    private var level: RoomNotifyLevel? { room.notifyLevel.flatMap(RoomNotifyLevel.init) }

    var body: some View {
        Menu {
            Picker("Notifications", selection: Binding(get: { level }, set: choose)) {
                Text("Default").tag(RoomNotifyLevel?.none)
                Text("All messages").tag(RoomNotifyLevel?.some(.all))
                Text("Mentions only").tag(RoomNotifyLevel?.some(.mentions))
                Text("Mute").tag(RoomNotifyLevel?.some(.mute))
            }
        } label: { Image(systemName: level == .mute ? "bell.slash" : "bell") }
        .accessibilityLabel("Notifications for this chat").accessibilityIdentifier("notify-level")
    }

    private func choose(_ next: RoomNotifyLevel?) {
        guard next != level else { return }
        Task {
            if !(await workspace.rooms.setNotifyLevel(room.id, next)) { toasts.show("Could not save your notification choice. Try again.", isError: true) }
        }
    }
}
