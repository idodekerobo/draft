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

struct StatusDot: View {
    let color: Color
    var body: some View { Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true) }
}
