import DraftKit
import SwiftUI

struct NewChatView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var kind = RoomKind.dm
    @State private var name = ""
    @State private var picked: [String] = []
    @State private var search = ""
    @State private var isBusy = false
    @State private var problem: String?
    /// Set when the answer was lost: chats that could be the one it made. The person decides.
    @State private var matches: [Room]?

    private var engine: RoomsEngine { workspace.rooms }
    private var people: [RoomPerson] { engine.people.filter { $0.id != workspace.identity.id } }
    private var needsName: Bool { kind == .channel || picked.count > 1 }
    private var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canCreate: Bool { !isBusy && (!needsName || !cleanName.isEmpty) && (kind == .channel || !picked.isEmpty) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Picker("Kind of chat", selection: $kind) { Text("People").tag(RoomKind.dm); Text("Channel").tag(RoomKind.channel) }.pickerStyle(.segmented).shownInReplay()
                }.listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                if needsName {
                    Section {
                        TextField(kind == .channel ? "Channel name" : "Group name", text: $name).accessibilityIdentifier("chat-name")
                            .onChange(of: name) { _, new in if new.count > RoomLimits.nameCharacters { name = String(new.prefix(RoomLimits.nameCharacters)) } }
                    } footer: { if kind == .channel { Text("Everyone in your workspace can read a channel.") } }
                }
                if let problem { Text(problem).foregroundStyle(Color(.bad)).accessibilityIdentifier("new-chat-problem") }
                if let matches {
                    Section("Draft could not confirm it was made") {
                        ForEach(matches) { room in Button("Open \(engine.title(of: room)), made \(Words.moment(room.createdAt))") { open(room) } }
                        Button("Create a new one") { create() }
                    }
                }
                if kind == .dm {
                    Section("People") {
                        if people.isEmpty { Text("Invite a teammate first. You're the only person here.").foregroundStyle(Color(.textSecondary)) }
                        if people.count > 6 { TextField("Find a person", text: $search).autocorrectionDisabled().accessibilityIdentifier("find-person") }
                        ForEach(people.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }) { person in
                            Button { toggle(person.id) } label: {
                                HStack(spacing: 12) {
                                    Avatar(id: person.id, name: person.name, size: 32)
                                    Text(person.name).foregroundStyle(Color(.textPrimary))
                                    Spacer()
                                    Image(systemName: picked.contains(person.id) ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(picked.contains(person.id) ? Color(.accent) : Color(.line))
                                }.contentShape(.rect)
                            }
                            .accessibilityAddTraits(picked.contains(person.id) ? .isSelected : []).accessibilityIdentifier("person-\(person.name)")
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden).background(Color(.background)).listRowBackground(Color(.raised))
            .navigationTitle("New chat").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isBusy { ProgressView() } else { Button("Create", action: create).disabled(!canCreate).accessibilityIdentifier("create-chat") }
                }
            }
            .onAppear { if router.tab == .chats { kind = .channel } }
            .onChange(of: kind) { problem = nil; matches = nil }
            .interactiveDismissDisabled(isBusy)
        }
        .tint(Color(.accent))
    }

    private func toggle(_ id: String) {
        problem = nil; matches = nil
        if let index = picked.firstIndex(of: id) { picked.remove(at: index) }
        else if picked.count < RoomLimits.members - 1 { picked.append(id) }
        else { problem = "A chat can have up to \(RoomLimits.members) people." }
    }

    private func open(_ room: Room) {
        dismiss()
        router.open(.room(room.id), in: room.kind == .channel ? .chats : .dms)
    }

    private func create() {
        guard canCreate else { return }
        let input = CreateRoomInput(kind: kind, name: needsName ? cleanName : nil, memberIds: kind == .dm ? picked : [])
        isBusy = true; problem = nil; matches = nil
        Task {
            defer { isBusy = false }
            do {
                let room = try await engine.create(input)
                Analytics.track(.roomCreated(kind: room.analyticsKind))
                open(room)
            }
            catch let error as APIError {
                problem = RoomsEngine.message(for: error)
                // The server may have made it. A one-to-one chat is found again by asking for it, so only the others need a choice.
                guard case .unclear = error, needsName, await engine.refresh() else { return }
                matches = engine.possibleMatches(input)
                problem = nil
            } catch {}
        }
    }
}
