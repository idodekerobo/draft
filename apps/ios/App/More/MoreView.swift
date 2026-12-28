import DraftKit
import SwiftUI

struct MoreView: View {
    var body: some View {
        List {
            row("Routines", "Work Draft does on a schedule", "clock.arrow.2.circlepath", .routines)
            row("Context", "What Draft knows about your team", "book.closed", .context)
            row("Activity", "What Draft ran, and how it went", "list.bullet.rectangle", .activity)
            row("Connections", "The tools Draft works with", "link", .connections)
            row("Settings", "Your account and this phone", "gearshape", .settings)
        }
        .page().navigationTitle("More")
    }
    private func row(_ title: String, _ detail: String, _ icon: String, _ route: Route) -> some View {
        NavigationLink(value: route) {
            HStack(spacing: 14) {
                Image(systemName: icon).shownInReplay().font(.title3).foregroundStyle(Color(.accent)).frame(width: 40, height: 40).background(Color(.selected), in: .rect(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 2) { Text(title).fontWeight(.semibold); Text(detail).font(.subheadline).foregroundStyle(Color(.textSecondary)) }
            }.padding(.vertical, 4)
        }.listRowBackground(Color(.raised)).accessibilityIdentifier("more-\(title)")
    }
}

extension View {
    /// The look every list page under More shares.
    func page() -> some View { scrollContentBackground(.hidden).background(Color(.background)) }
}

/// One thing a page loads. What was loaded stays while it loads again, and an old answer never replaces a newer one.
@MainActor @Observable
final class Loaded<Value> {
    private(set) var value: Value?
    private(set) var error: Error?
    @ObservationIgnored private var asked = 0

    func load(_ work: () async throws -> Value) async {
        asked += 1
        let mine = asked
        do { let fresh = try await work(); if mine == asked { value = fresh; error = nil } }
        catch is CancellationError {}
        catch { if mine == asked { self.error = error } }
    }
    func set(_ value: Value) { asked += 1; self.value = value; error = nil }
}

struct LoadedView<Value, Content: View>: View {
    let loaded: Loaded<Value>
    let what: String
    let reload: () async -> Void
    @ViewBuilder let content: (Value) -> Content
    var body: some View {
        Group {
            if let value = loaded.value { content(value) }
            else if let error = loaded.error { ScrollView { Failed(text: (error as? APIError) == .offline ? "You need a connection to see \(what)." : "Could not load \(what).", retry: reload) } }
            else { ScrollView { Skeleton() } }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct StatusDot: View {
    let color: Color
    var body: some View { Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true) }
}
